--- Server half of the sd-mcp bridge: the HTTP surface the Node MCP talks to,
--- plus the job registry that turns "run this on the player's game" into a
--- single request/response round trip.
---
--- Everything is one POST /rpc endpoint with a `method` field rather than a
--- route per verb. Adding a verb then means adding one table entry in
--- verbs.lua, with no routing, parsing or auth code to touch.

local RESOURCE = GetCurrentResourceName()
local VERSION = GetResourceMetadata(RESOURCE, 'version', 0) or '0.0.0'
local TOKEN = GetConvar('sd_mcp_token', 'sd-mcp-dev')
local STARTED_AT = os.time()

--- Hard ceiling on any single RPC. The MCP client has its own timeout, but the
--- server must guarantee a response regardless - a request that never resolves
--- is far worse than one that fails, because it strands the caller.
local DEFAULT_TIMEOUT_MS = 15000

---@type table<string, fun(params: table, done: fun(result: table))>
SDMCP.methods = {}

local pending = {}
local jobSeq = 0

-------------------------------------------------------------------------------
-- Player targeting
-------------------------------------------------------------------------------

--- Turn a caller-supplied target into a connected player id.
---
--- Defaulting to the only connected player is deliberate: on a dev box there is
--- normally exactly one, and making the caller look up their own server id
--- before every call is friction with no upside.
---@param target any
---@return number? source, string? err
function SDMCP.resolveTarget(target)
    local players = GetPlayers()

    if target == nil or target == 'auto' or target == '' then
        if #players == 0 then
            return nil, 'no players connected - join the server first'
        end

        -- With several players this picks the lowest id rather than guessing at
        -- intent; callers who care pass an explicit source.
        return tonumber(players[1])
    end

    local source = tonumber(target)
    if not source then
        return nil, ('target must be a numeric player id, got: %s'):format(tostring(target))
    end

    if not GetPlayerName(source) then
        return nil, ('player %d is not connected'):format(source)
    end

    return source
end

-------------------------------------------------------------------------------
-- Client dispatch
-------------------------------------------------------------------------------

--- Send an op to a player's client and invoke `done` with the outcome.
--- Always calls `done` exactly once, timeout included.
---@param source number
---@param op string
---@param args table?
---@param done fun(result: table)
---@param timeoutMs number?
function SDMCP.dispatchClient(source, op, args, done, timeoutMs)
    jobSeq = jobSeq + 1

    local jobId = jobSeq
    pending[jobId] = { source = source, done = done }

    TriggerClientEvent('sd-mcp:exec', source, jobId, op, args or {})

    SetTimeout(timeoutMs or DEFAULT_TIMEOUT_MS, function()
        local job = pending[jobId]
        if not job then return end

        pending[jobId] = nil
        job.done({
            ok = false,
            error = ('client did not respond within %dms (op: %s)'):format(timeoutMs or DEFAULT_TIMEOUT_MS, op),
        })
    end)
end

RegisterNetEvent('sd-mcp:result', function(jobId, ok, payload)
    local job = pending[jobId]
    if not job then return end

    -- A client can only answer for a job that was dispatched to it. Without
    -- this, any connected player could forge results for someone else's job.
    if job.source ~= source then return end

    pending[jobId] = nil

    if ok then
        -- eval returns its own ok/error envelope; pass it through intact so a
        -- failed chunk reads as a failure rather than a successful nil.
        if type(payload) == 'table' and payload.ok ~= nil then
            job.done(payload)
        else
            job.done({ ok = true, result = payload })
        end
    else
        job.done({ ok = false, error = tostring(payload) })
    end
end)

AddEventHandler('playerDropped', function()
    local dropped = source

    for jobId, job in pairs(pending) do
        if job.source == dropped then
            pending[jobId] = nil
            job.done({ ok = false, error = 'target player disconnected mid-request' })
        end
    end
end)

-------------------------------------------------------------------------------
-- HTTP
-------------------------------------------------------------------------------

local function respond(res, status, body)
    res.writeHead(status, {
        ['Content-Type'] = 'application/json; charset=utf-8',
    })
    res.send(json.encode(body))
end

--- Run a method and guarantee exactly one response, whatever it does.
---
--- Three ways a handler can misbehave - throw, call done twice, or never call
--- done at all - and all three are contained here rather than in every verb.
local function invoke(res, name, params)
    local handler = SDMCP.methods[name]

    if not handler then
        local known = {}
        for method in pairs(SDMCP.methods) do known[#known + 1] = method end
        table.sort(known)

        return respond(res, 400, {
            ok = false,
            error = ('unknown method: %s'):format(tostring(name)),
            known = known,
        })
    end

    local finished = false

    local function done(result)
        if finished then return end
        finished = true

        respond(res, 200, result)
    end

    SetTimeout(params.timeout or DEFAULT_TIMEOUT_MS, function()
        done({ ok = false, error = ('method %s timed out server-side'):format(name) })
    end)

    local ok, err = pcall(handler, params, done)

    if not ok then
        done({ ok = false, error = ('handler crashed: %s'):format(tostring(err)) })
    end
end

SetHttpHandler(function(req, res)
    local path = req.path or '/'

    if path == '/health' then
        return respond(res, 200, {
            ok = true,
            resource = RESOURCE,
            version = VERSION,
            uptimeSeconds = os.time() - STARTED_AT,
            players = #GetPlayers(),
            methods = (function()
                local n = 0
                for _ in pairs(SDMCP.methods) do n = n + 1 end
                return n
            end)(),
        })
    end

    if path ~= '/rpc' then
        return respond(res, 404, { ok = false, error = ('no such route: %s'):format(path) })
    end

    if req.method ~= 'POST' then
        return respond(res, 405, { ok = false, error = 'POST required' })
    end

    req.setDataHandler(function(body)
        local decoded, payload = pcall(json.decode, body)

        if not decoded or type(payload) ~= 'table' then
            return respond(res, 400, { ok = false, error = 'body must be a JSON object' })
        end

        if payload.token ~= TOKEN then
            return respond(res, 403, { ok = false, error = 'bad or missing token' })
        end

        invoke(res, payload.method, payload.params or {})
    end)
end)

AddEventHandler('onResourceStart', function(resource)
    if resource ~= RESOURCE then return end

    print(('^2[sd-mcp]^7 bridge up on /%s/rpc - token %s'):format(
        RESOURCE,
        TOKEN == 'sd-mcp-dev' and '^3default (set sd_mcp_token to change)^7' or '^2custom^7'
    ))
end)
