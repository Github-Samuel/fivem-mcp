--- Shared helpers for sd-mcp. Loaded on both client and server.
--- Kept dependency-free on purpose: this file has to work even when every other
--- resource on the box is broken, because that is exactly when it gets used.

SDMCP = SDMCP or {}

--- Client-side op registry. Lives here rather than in client/main.lua so that
--- every client file can register into the same table without caring which one
--- the manifest loads first.
SDMCP.ops = SDMCP.ops or {}

local MAX_DEPTH = 6
local MAX_KEYS = 250

--- Convert an arbitrary Lua value into something json.encode can survive.
--- CFX vector types are not plain tables and will blow up the encoder, and a
--- table containing a function or a cycle will hang it, so everything gets
--- flattened here before it goes near JSON.
---@param value any
---@param depth? number
---@param seen? table
---@return any
function SDMCP.sanitize(value, depth, seen)
    depth = depth or 0
    seen = seen or {}

    local kind = type(value)

    if kind == 'vector2' then
        return { x = value.x, y = value.y }
    elseif kind == 'vector3' then
        return { x = value.x, y = value.y, z = value.z }
    elseif kind == 'vector4' then
        return { x = value.x, y = value.y, z = value.z, w = value.w }
    elseif kind == 'function' or kind == 'thread' or kind == 'userdata' then
        return ('<%s>'):format(kind)
    elseif kind ~= 'table' then
        return value
    end

    if seen[value] then return '<cycle>' end
    if depth >= MAX_DEPTH then return '<max depth>' end

    seen[value] = true

    -- Sequences keep their integer keys. Stringifying every key turned arrays
    -- into objects on the way out, which is what silently swallowed captured
    -- print() output: the JSON encoder emitted {"1":"..."} and the reader was
    -- checking .length. Anything non-sequential still falls back to strings,
    -- because JSON object keys have to be strings regardless.
    local out, count = {}, 0
    local asArray = SDMCP.isSequence(value)

    for k, v in pairs(value) do
        count = count + 1
        if count > MAX_KEYS then
            out[asArray and (count) or '__truncated'] = asArray and '<truncated>' or true
            break
        end
        out[asArray and k or tostring(k)] = SDMCP.sanitize(v, depth + 1, seen)
    end

    seen[value] = nil

    return out
end

--- True when a table is a 1..n integer sequence, i.e. a JSON array.
---@param t table
---@return boolean
function SDMCP.isSequence(t)
    local n = 0

    for k in pairs(t) do
        if type(k) ~= 'number' or k % 1 ~= 0 or k < 1 then return false end
        n = n + 1
    end

    return n == #t
end

--- Compile and run a chunk of Lua, capturing its return value, its error and
--- anything it printed.
---
--- print() is shadowed rather than left alone so that output lands in the RPC
--- response instead of scrolling past in a console nobody is watching. The
--- environment falls through to _G so the chunk can still reach every native
--- and export as normal.
---@param code string
---@param chunkName string
---@return table result
function SDMCP.runChunk(code, chunkName)
    local output = {}

    local env = setmetatable({
        print = function(...)
            local parts = {}
            for i = 1, select('#', ...) do
                parts[#parts + 1] = tostring((select(i, ...)))
            end
            output[#output + 1] = table.concat(parts, '\t')
        end,
    }, { __index = _G })

    local fn, compileError = load(code, chunkName, 't', env)

    if not fn then
        return { ok = false, error = ('compile error: %s'):format(compileError), output = output }
    end

    local ok, result = pcall(fn)

    if not ok then
        return { ok = false, error = tostring(result), output = output }
    end

    return { ok = true, result = SDMCP.sanitize(result), output = output }
end

--- Call a native (or anything) that may not exist on this build.
---
--- Natives get renamed and removed between game builds, and a single missing one
--- inside a twenty-field snapshot would otherwise take the whole response with
--- it. Anything optional goes through here and simply reads as nil.
---@param fn any
---@param ... any
---@return any
function SDMCP.try(fn, ...)
    if type(fn) ~= 'function' then return nil end

    local ok, result = pcall(fn, ...)

    if not ok then return nil end

    return result
end

--- Number of entries in a table, including non-sequential ones.
---@param t table?
---@return number
function SDMCP.count(t)
    if type(t) ~= 'table' then return 0 end

    local n = 0
    for _ in pairs(t) do n = n + 1 end

    return n
end

--- Round to a fixed number of decimals. Coordinates and healths are read by a
--- language model; fourteen significant figures are pure noise in that context.
---@param value number?
---@param places? number
---@return number?
function SDMCP.round(value, places)
    if type(value) ~= 'number' then return value end

    -- NaN and infinity are not representable in JSON, and cjson emits them as the
    -- bare words NaN/Infinity - which makes the *entire* response unparseable on
    -- the far side, reported as the useless "sd-mcp returned non-JSON". A single
    -- bad coordinate should cost that one field, not the whole call. NaN ~= NaN.
    if value ~= value or value == math.huge or value == -math.huge then return nil end

    local factor = 10 ^ (places or 2)

    return math.floor(value * factor + 0.5) / factor
end

--- Case-insensitive substring match that treats a nil needle as "match all".
---@param haystack any
---@param needle string?
---@return boolean
function SDMCP.matches(haystack, needle)
    if not needle or needle == '' then return true end
    if type(haystack) ~= 'string' then return false end

    return haystack:lower():find(needle:lower(), 1, true) ~= nil
end

-------------------------------------------------------------------------------
-- Statebag spying
--
-- Shared rather than client-only because both halves need it and the semantics
-- must not drift: the server sees every replicated change with nobody connected,
-- the client also sees local-only writes that never leave the machine.
-------------------------------------------------------------------------------

SDMCP.stateWatch = SDMCP.stateWatch or { handlers = {}, log = {}, dropped = 0 }

local STATE_LIMIT = 120

--- Shared by the client op and the server verb: same shape, same semantics.
---@param args table
---@return table? result, string? err
function SDMCP.watchState(args)
    local action = args.action or 'add'
    local store = SDMCP.stateWatch

    if action == 'poll' then
        local out = {}

        for _, entry in ipairs(store.log) do
            if SDMCP.matches(entry.key, args.key) and SDMCP.matches(entry.bag, args.bag) then
                out[#out + 1] = entry
            end
        end

        if args.drain then store.log, store.dropped = {}, 0 end

        return { changes = out, count = #out, dropped = store.dropped, watching = #store.handlers }
    end

    if action == 'clear' then
        local cleared = 0

        for _, cookie in ipairs(store.handlers) do
            RemoveStateBagChangeHandler(cookie)
            cleared = cleared + 1
        end

        store.handlers, store.log, store.dropped = {}, {}, 0

        return { cleared = cleared }
    end

    if action ~= 'add' then
        return nil, ('unknown watch_state action: %s'):format(tostring(action))
    end

    -- Both filters nil means every key on every bag, which on a populated server
    -- is thousands of changes a minute. Allowed, because sometimes that is the
    -- only way to find out what a resource touches, but the log is capped and
    -- the drop count is reported so nobody mistakes a truncated log for a quiet
    -- one.
    local key = args.key
    local bag = args.bag

    local cookie = AddStateBagChangeHandler(key, bag, function(bagName, changedKey, value, _, replicated)
        if #store.log >= STATE_LIMIT then
            store.dropped = store.dropped + 1
            return
        end

        store.log[#store.log + 1] = {
            at = GetGameTimer(),
            bag = bagName,
            key = changedKey,
            value = SDMCP.sanitize(value),
            replicated = replicated,
        }
    end)

    store.handlers[#store.handlers + 1] = cookie

    return {
        watching = #store.handlers,
        key = key or '<any key>',
        bag = bag or '<any bag>',
        note = (not key and not bag) and 'watching everything - expect volume, and check dropped on poll' or nil,
    }
end

