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
-- Instance identity
-------------------------------------------------------------------------------

--- Which connected sources are automation clients. `[source] = true`.
---
--- This cannot be derived from identifiers. The bot runs as a FiveM `-cl2`
--- second instance on the same Rockstar account, so its `license:` and
--- `license2:` are byte-identical to the human client's - the only difference
--- that reaches the server is the `sd_mcp_bot` convar the bot is launched with,
--- which each client reports for itself.
local isBot = {}

RegisterNetEvent('sd-mcp:announce', function(bot)
    local src = source
    isBot[src] = bot and true or nil
end)

--- First connected source matching a predicate, in ascending id order.
---@param want fun(source: number): boolean
---@return number?
local function findPlayer(want)
    local players = GetPlayers()
    local best

    for i = 1, #players do
        local src = tonumber(players[i])
        if src and want(src) and (not best or src < best) then best = src end
    end

    return best
end

-------------------------------------------------------------------------------
-- Player targeting
-------------------------------------------------------------------------------

--- Turn a caller-supplied target into a connected player id.
---
--- `auto` prefers the bot. Every client op is a side effect on somebody's game -
--- teleports, spawned vehicles, forced animations - and doing that to the human
--- at the keyboard because they happened to hold the lower id is the wrong
--- default. The bot exists to absorb exactly that.
---@param target any
---@return number? source, string? err
function SDMCP.resolveTarget(target)
    local players = GetPlayers()

    if target == 'bot' then
        local bot = findPlayer(function(src) return isBot[src] end)
        return bot, not bot and
            'no bot client connected - launch the cl2 instance with +set sd_mcp_bot 1' or nil
    end

    if target == 'me' or target == 'human' then
        local human = findPlayer(function(src) return not isBot[src] end)
        return human, not human and 'no human client connected' or nil
    end

    if target == nil or target == 'auto' or target == '' then
        if #players == 0 then
            return nil, 'no players connected - start the bot client or join the server'
        end

        -- Bot first; otherwise the lowest id rather than guessing at intent.
        return findPlayer(function(src) return isBot[src] end) or tonumber(players[1])
    end

    local source = tonumber(target)
    if not source then
        return nil, ('target must be a numeric player id, "bot", "me" or "auto", got: %s'):format(tostring(target))
    end

    if not GetPlayerName(source) then
        return nil, ('player %d is not connected'):format(source)
    end

    return source
end

--- Who is who, for reporting. Used by `health` and the `players` verb.
---@return table
function SDMCP.instances()
    local players = GetPlayers()
    local out = {}

    for i = 1, #players do
        local src = tonumber(players[i])
        if src then
            out[#out + 1] = {
                source = src,
                name = GetPlayerName(src),
                bot = isBot[src] and true or false,
            }
        end
    end

    return out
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

    isBot[dropped] = nil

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

    -- `isBot` lives in this Lua state and does not survive a restart, so anyone
    -- already connected has to say who they are again. Without this, restarting
    -- sd-mcp silently demotes the bot to "unknown" and `auto` starts driving the
    -- human client instead.
    TriggerClientEvent('sd-mcp:whoAreYou', -1)
end)
