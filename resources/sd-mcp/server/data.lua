--- Server verbs that answer questions about the box rather than the game world:
--- the database, the item and job registries, convars, statebags, and the
--- batching that keeps a multi-step check to a single round trip.
---
--- Everything here works with nobody connected, which is the point - half of an
--- edit-test loop happens while the game is still loading.

local methods = SDMCP.methods

local INVENTORY = 'ox_inventory'
local CORE = 'qbx_core'
local WEATHERSYNC = 'Renewed-Weathersync'

---@param name string
---@return boolean
local function running(name)
    return GetResourceState(name) == 'started'
end

---@param resource string
---@param done fun(result: table)
---@return boolean available
local function needs(resource, done)
    if running(resource) then return true end

    done({ ok = false, error = ('%s is not started - this verb needs it'):format(resource) })

    return false
end

-------------------------------------------------------------------------------
-- Batching
-------------------------------------------------------------------------------

--- Run several verbs in order inside one HTTP request.
---
--- Every check worth making is really three calls - set something up, do the
--- thing, read the result - and paying a full round trip for each one is both
--- slow and, worse, leaves gaps in which the world can change. Sequential rather
--- than parallel because the whole value is that step two sees step one.
methods['server.batch'] = function(params, done)
    local calls = params.calls

    if type(calls) ~= 'table' or #calls == 0 then
        return done({ ok = false, error = 'calls must be a non-empty array of { method, params }' })
    end

    if #calls > 25 then
        return done({ ok = false, error = ('at most 25 calls per batch, got %d'):format(#calls) })
    end

    local stopOnError = params.stopOnError ~= false
    local budget = math.max(1500, math.floor((tonumber(params.timeout) or 15000) / #calls) - 250)
    local results, index, finished = {}, 0, false

    local function finish()
        if finished then return end
        finished = true

        local failures = 0
        for _, entry in ipairs(results) do
            if not entry.ok then failures = failures + 1 end
        end

        done({
            ok = failures == 0,
            error = failures > 0 and ('%d of %d calls failed'):format(failures, #calls) or nil,
            result = { requested = #calls, ran = #results, failed = failures, results = results },
        })
    end

    local function step()
        index = index + 1

        local call = calls[index]
        if not call then return finish() end

        local name = call.method
        local handler = type(name) == 'string' and SDMCP.methods[name] or nil

        -- A batch inside a batch would nest timeouts in a way nothing can
        -- reason about, and there is no case for it: flatten the list instead.
        if name == 'server.batch' then
            results[#results + 1] = { method = name, ok = false, error = 'batch cannot contain another batch' }

            return finish()
        end

        if not handler then
            results[#results + 1] = { method = tostring(name), ok = false, error = 'unknown method' }

            if stopOnError then return finish() end

            return step()
        end

        local answered = false

        local function sub(result)
            if answered then return end
            answered = true

            result = type(result) == 'table' and result or { ok = false, error = 'verb returned nothing' }

            results[#results + 1] = {
                method = name,
                ok = result.ok == true,
                result = result.result,
                error = result.error,
                output = result.output,
            }

            if stopOnError and result.ok ~= true then return finish() end

            step()
        end

        local callParams = call.params or {}
        callParams.timeout = callParams.timeout or budget

        -- A verb that never calls back would strand the whole batch, so each
        -- step carries its own deadline rather than trusting the verb.
        SetTimeout(budget + 500, function()
            sub({ ok = false, error = ('call %d (%s) did not answer within %dms'):format(index, name, budget) })
        end)

        local ok, err = pcall(handler, callParams, sub)

        if not ok then sub({ ok = false, error = ('handler crashed: %s'):format(tostring(err)) }) end
    end

    step()
end

--- Every method name the bridge answers to, which is what makes batch usable:
--- a batch entry is a raw RPC method, not a tool name, and guessing between the
--- two is the one thing about batching that is not obvious.
methods['server.methods'] = function(params, done)
    local out = {}

    for name in pairs(SDMCP.methods) do
        if SDMCP.matches(name, params.query) then out[#out + 1] = name end
    end

    table.sort(out)

    done({ ok = true, result = { count = #out, methods = out } })
end

-------------------------------------------------------------------------------
-- Database
-------------------------------------------------------------------------------

local SQL_MODES = { query = 'query', single = 'single', scalar = 'scalar', insert = 'insert', update = 'update' }

--- Statements that only read. Anything else needs allowWrite, which is not a
--- permission check - it is a typo check, and it has to be, because this runs
--- against the live character database.
local function isReadOnly(sql)
    return sql:match('^%s*[Ss][Ee][Ll][Ee][Cc][Tt]%s')
        or sql:match('^%s*[Ss][Hh][Oo][Ww]%s')
        or sql:match('^%s*[Dd][Ee][Ss][Cc]')
        or sql:match('^%s*[Ee][Xx][Pp][Ll][Aa][Ii][Nn]%s')
end

methods['server.sql'] = function(params, done)
    if not needs('oxmysql', done) then return end

    local query = params.query

    if type(query) ~= 'string' or query == '' then
        return done({ ok = false, error = 'query must be a non-empty string' })
    end

    local mode = SQL_MODES[params.mode or 'query']

    if not mode then
        return done({ ok = false, error = ('mode must be query/single/scalar/insert/update, got %s'):format(tostring(params.mode)) })
    end

    if not isReadOnly(query) and params.allowWrite ~= true then
        return done({
            ok = false,
            error = 'this statement writes - pass allowWrite: true to confirm',
            hint = 'it runs against the live character database, so writes are opt-in per call',
        })
    end

    local limit = math.min(tonumber(params.limit) or 50, 500)

    exports.oxmysql[mode](exports.oxmysql, query, params.params or {}, function(result, err)
        if err then
            return done({ ok = false, error = ('mysql: %s'):format(tostring(type(err) == 'table' and (err.message or json.encode(err)) or err)) })
        end

        if type(result) ~= 'table' then
            return done({ ok = true, result = { mode = mode, value = result } })
        end

        local rows, total = {}, 0

        for _, row in ipairs(result) do
            total = total + 1
            if total <= limit then rows[total] = SDMCP.sanitize(row) end
        end

        -- A `single` result is a row, not a list of rows, and flattening the two
        -- shapes would make the caller guess which they got.
        if total == 0 and next(result) then
            return done({ ok = true, result = { mode = mode, row = SDMCP.sanitize(result) } })
        end

        done({
            ok = true,
            result = {
                mode = mode,
                rowCount = total,
                returned = #rows,
                truncated = total > limit or nil,
                rows = rows,
            },
        })
    end)
end

-------------------------------------------------------------------------------
-- Registries
-------------------------------------------------------------------------------

--- Search the ox_inventory item registry.
---
--- Item names are per-server and unguessable - `bread` does not exist here,
--- `sandwich` does - and every wrong guess costs a failed give_item and a
--- confused detour. This is the list, searchable.
methods['server.items'] = function(params, done)
    if not needs(INVENTORY, done) then return end

    local items = exports[INVENTORY]:Items()

    if type(items) ~= 'table' then
        return done({ ok = false, error = 'ox_inventory returned no item registry' })
    end

    local query = params.query
    local limit = math.min(tonumber(params.limit) or 40, 200)
    local out, total = {}, 0

    for name, item in pairs(items) do
        if SDMCP.matches(name, query) or SDMCP.matches(item.label, query) then
            total = total + 1

            if #out < limit then
                out[#out + 1] = {
                    name = name,
                    label = item.label,
                    weight = item.weight,
                    stack = item.stack,
                    close = item.close,
                    consume = item.consume,
                    -- Only the fact that it has one: the client table is usually
                    -- a wall of image and export config nobody asked for.
                    hasClientHandler = item.client ~= nil or nil,
                    degrade = item.degrade,
                }
            end
        end
    end

    table.sort(out, function(a, b) return a.name < b.name end)

    done({
        ok = true,
        result = { matched = total, returned = #out, registrySize = SDMCP.count(items), items = out },
    })
end

--- Search the qbx_core shared registries: jobs, gangs, vehicles, weapons.
methods['server.shared'] = function(params, done)
    if not needs(CORE, done) then return end

    local kind = params.kind or 'jobs'
    local getters = {
        jobs = 'GetJobs',
        gangs = 'GetGangs',
        vehicles = 'GetVehiclesByName',
        weapons = 'GetWeapons',
    }

    local getter = getters[kind]

    if not getter then
        return done({ ok = false, error = ('kind must be jobs, gangs, vehicles or weapons - got %s'):format(tostring(kind)) })
    end

    local ok, registry = pcall(function() return exports[CORE][getter](exports[CORE]) end)

    if not ok or type(registry) ~= 'table' then
        return done({ ok = false, error = ('%s:%s() is unavailable on this core'):format(CORE, getter) })
    end

    local query = params.query
    local limit = math.min(tonumber(params.limit) or 40, 200)
    local out, total = {}, 0

    for key, entry in pairs(registry) do
        local label = type(entry) == 'table' and (entry.label or entry.name) or tostring(entry)

        if SDMCP.matches(tostring(key), query) or SDMCP.matches(label, query) then
            total = total + 1

            if #out < limit then
                local record = { key = tostring(key), label = label }

                -- Grades are the reason anyone asks about a job, so they are
                -- flattened to a list of levels rather than left nested.
                if kind == 'jobs' or kind == 'gangs' then
                    local grades = {}

                    for level, grade in pairs(type(entry) == 'table' and entry.grades or {}) do
                        grades[#grades + 1] = {
                            level = tonumber(level),
                            name = type(grade) == 'table' and grade.name or tostring(grade),
                            payment = type(grade) == 'table' and grade.payment or nil,
                        }
                    end

                    table.sort(grades, function(a, b) return (a.level or 0) < (b.level or 0) end)

                    record.grades = grades
                    record.defaultDuty = type(entry) == 'table' and entry.defaultDuty or nil
                end

                out[#out + 1] = record
            end
        end
    end

    table.sort(out, function(a, b) return a.key < b.key end)

    done({ ok = true, result = { kind = kind, matched = total, returned = #out, entries = out } })
end

-------------------------------------------------------------------------------
-- Convars and statebags
-------------------------------------------------------------------------------

methods['server.convar'] = function(params, done)
    local name = params.name

    if type(name) ~= 'string' then
        return done({ ok = false, error = 'name is required' })
    end

    if params.value == nil then
        local value = GetConvar(name, '')
        -- GetConvarBool only recognises "true"/"1", so the single most important
        -- convar on the box - onesync, whose value is literally "on" - reported
        -- bool = false while server.perf reported onesync = "on". Read the string
        -- as well, and only fall back to the native when it is not a known word.
        local lowered = value:lower()
        local truthy = lowered == 'true' or lowered == 'on' or lowered == 'yes' or lowered == '1'
        local falsy = lowered == 'false' or lowered == 'off' or lowered == 'no' or lowered == '0'

        return done({
            ok = true,
            result = {
                name = name,
                value = value,
                int = GetConvarInt(name, 0),
                bool = (truthy or (not falsy and GetConvarBool(name, false))) and true or false,
            },
        })
    end

    local value = tostring(params.value)

    if params.replicated then
        SetConvarReplicated(name, value)
    else
        SetConvar(name, value)
    end

    done({
        ok = true,
        result = { name = name, value = GetConvar(name, ''), replicated = params.replicated == true },
    })
end

--- Read or write any statebag: an entity's, a player's, or the global one.
---
--- Statebags are how modern resources publish their state, so writing one is
--- often the shortest honest way to put the world into the shape a test needs -
--- a vehicle with 12% fuel, a player flagged as handcuffed - without emulating
--- the whole flow that would normally set it.
methods['server.statebag'] = function(params, done)
    local scope = params.scope or 'player'
    local bag

    if scope == 'global' then
        bag = GlobalState
    elseif scope == 'entity' then
        local netId = tonumber(params.netId)
        if not netId then return done({ ok = false, error = 'netId is required for scope entity' }) end

        local entity = NetworkGetEntityFromNetworkId(netId)
        if entity == 0 or not DoesEntityExist(entity) then
            return done({ ok = false, error = ('no server-side entity for netId %d'):format(netId) })
        end

        bag = Entity(entity).state
    elseif scope == 'player' then
        local target, err = SDMCP.resolveTarget(params.target)
        if not target then return done({ ok = false, error = err }) end

        bag = Player(target).state
    else
        return done({ ok = false, error = ('scope must be player, entity or global - got %s'):format(tostring(scope)) })
    end

    if params.value == nil and params.action ~= 'set' then
        if params.key then
            return done({ ok = true, result = { scope = scope, key = params.key, value = SDMCP.sanitize(bag[params.key]) } })
        end

        -- GlobalState is a proxy, not a table: pairs() over it yields nothing,
        -- so a keyless read looks like an empty world rather than an unanswerable
        -- question. Entity and player bags do enumerate.
        if scope == 'global' then
            return done({
                ok = false,
                error = 'the global statebag cannot be enumerated - ask for a specific key',
                hint = 'common keys: weather, currentTime, freezeTime, timeScale, blackOut, isNight',
            })
        end

        return done({ ok = true, result = { scope = scope, value = SDMCP.sanitize(bag) } })
    end

    if type(params.key) ~= 'string' then
        return done({ ok = false, error = 'key is required when setting' })
    end

    -- Replicated by default: an unreplicated write is invisible to the client,
    -- which looks exactly like the write having failed.
    bag:set(params.key, params.value, params.replicated ~= false)

    done({
        ok = true,
        result = { scope = scope, key = params.key, value = SDMCP.sanitize(bag[params.key]), replicated = params.replicated ~= false },
    })
end

methods['server.bucket'] = function(params, done)
    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    if params.bucket == nil then
        return done({ ok = true, result = { target = target, bucket = GetPlayerRoutingBucket(target) } })
    end

    local bucket = math.floor(tonumber(params.bucket) or 0)

    SetPlayerRoutingBucket(target, bucket)

    if params.entityLockdown then
        SetRoutingBucketEntityLockdownMode(bucket, tostring(params.entityLockdown))
    end

    done({
        ok = true,
        result = { target = target, bucket = GetPlayerRoutingBucket(target), note = 'bucket 0 is the shared world' },
    })
end

-------------------------------------------------------------------------------
-- Exports and compilation
-------------------------------------------------------------------------------

methods['server.export_call'] = function(params, done)
    if type(params.resource) ~= 'string' or type(params.method) ~= 'string' then
        return done({ ok = false, error = 'resource and method are required' })
    end

    local state = GetResourceState(params.resource)

    if state ~= 'started' then
        return done({ ok = false, error = ('%s is %s, not started'):format(params.resource, state) })
    end

    local target = exports[params.resource]
    local fn = target and target[params.method]

    if type(fn) ~= 'function' then
        return done({ ok = false, error = ('%s has no server export %q'):format(params.resource, params.method) })
    end

    local returned = table.pack(pcall(fn, target, table.unpack(params.args or {})))

    if not returned[1] then
        return done({ ok = false, error = ('export %s:%s errored: %s'):format(params.resource, params.method, tostring(returned[2])) })
    end

    local values = {}
    for index = 2, returned.n do values[index - 1] = SDMCP.sanitize(returned[index]) end

    done({
        ok = true,
        result = { resource = params.resource, method = params.method, returned = values, count = returned.n - 1 },
    })
end

--- Compile every named file of a resource without running it.
---
--- The runtime's own loader is used rather than an external luac, so CFX
--- dialect - `?.`, the compile flags this server actually runs with - is judged
--- by the thing that will judge it for real. Files are read server-side with
--- LoadResourceFile, so nothing has to travel over the wire.
methods['server.lua_check'] = function(params, done)
    local resource = params.resource

    if type(resource) ~= 'string' then
        return done({ ok = false, error = 'resource is required' })
    end

    if GetResourceState(resource) == 'missing' then
        return done({ ok = false, error = ('no such resource: %s'):format(resource) })
    end

    local files = params.files

    if type(files) ~= 'table' or #files == 0 then
        return done({ ok = false, error = 'files must be a non-empty array of resource-relative paths' })
    end

    local results, failed = {}, 0

    for _, file in ipairs(files) do
        local source = LoadResourceFile(resource, file)

        if not source then
            failed = failed + 1
            results[#results + 1] = { file = file, ok = false, error = 'file not found inside the resource' }
        else
            local chunk, compileError = load(source, ('@%s/%s'):format(resource, file), 't')

            if chunk then
                results[#results + 1] = { file = file, ok = true, bytes = #source }
            else
                failed = failed + 1
                results[#results + 1] = { file = file, ok = false, error = tostring(compileError) }
            end
        end
    end

    done({
        ok = failed == 0,
        error = failed > 0 and ('%d of %d files failed to compile'):format(failed, #files) or nil,
        result = { resource = resource, checked = #files, failed = failed, files = results },
    })
end

-------------------------------------------------------------------------------
-- Environment, synced
-------------------------------------------------------------------------------

--- Time and weather that everyone sees, not just one client.
---
--- Renewed-Weathersync drives both from GlobalState and reasserts them every
--- few seconds, so a client-side SetWeatherTypeNow is reverted almost
--- immediately. Writing the same GlobalState keys it writes is the only change
--- that sticks, and it needs no ACE because it is not a console command.
methods['server.world'] = function(params, done)
    local action = params.action or 'get'

    if not running(WEATHERSYNC) then
        -- No sync resource: fall through to the client's own overrides, which
        -- are then authoritative because nothing is fighting them.
        local target, err = SDMCP.resolveTarget(params.target)
        if not target then return done({ ok = false, error = err }) end

        return SDMCP.dispatchClient(target, 'world', params, done, params.timeout)
    end

    if action == 'get' then
        return done({
            ok = true,
            result = {
                syncedBy = WEATHERSYNC,
                weather = SDMCP.sanitize(GlobalState.weather),
                currentTime = SDMCP.sanitize(GlobalState.currentTime),
                freezeTime = GlobalState.freezeTime,
                timeScale = GlobalState.timeScale,
                blackOut = GlobalState.blackOut,
                isNight = GlobalState.isNight,
            },
        })
    end

    if action == 'time' then
        local hour = tonumber(params.hour)
        if not hour then return done({ ok = false, error = 'hour is required' }) end

        GlobalState.currentTime = {
            hour = math.max(0, math.min(23, math.floor(hour))),
            minute = math.max(0, math.min(59, math.floor(tonumber(params.minute) or 0))),
        }

        if params.freeze ~= nil then GlobalState.freezeTime = params.freeze and true or false end

        return done({ ok = true, result = { currentTime = SDMCP.sanitize(GlobalState.currentTime), frozen = GlobalState.freezeTime } })
    end

    if action == 'weather' then
        local weather = params.weather and tostring(params.weather):upper() or nil
        if not weather then return done({ ok = false, error = 'weather is required' }) end

        GlobalState.weather = {
            weather = weather,
            time = math.floor(tonumber(params.transitionMs) or 15000),
        }

        return done({
            ok = true,
            result = {
                weather = weather,
                syncedBy = WEATHERSYNC,
                note = 'holds until the sync resource next rolls the forecast; freeze it or restart to release',
            },
        })
    end

    if action == 'blackout' then
        GlobalState.blackOut = params.enabled ~= false

        return done({ ok = true, result = { blackOut = GlobalState.blackOut } })
    end

    -- Anything the sync resource does not own (ground probes, streaming waits,
    -- waypoints) is still a client question.
    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    SDMCP.dispatchClient(target, 'world', params, done, params.timeout)
end

-------------------------------------------------------------------------------
-- Snapshots
--
-- Test isolation. Anything that runs a scenario twice needs the second run to
-- start where the first one did, and restoring by hand - re-teleport, re-give,
-- re-set the job - is both tedious and the thing you forget.
-------------------------------------------------------------------------------

local snapshots = {}

--- Gather everything a snapshot holds for one player.
---
--- Position comes from the client rather than PlayerData: the persisted position
--- lags by a save interval, and a restore to it would silently teleport the
--- player somewhere they were minutes ago.
---@param target number
---@param timeout number?
---@param done fun(snapshot: table?, err: string?)
local function collectState(target, timeout, done)
    SDMCP.dispatchClient(target, 'state', {}, function(state)
        if not state.ok then
            return done(nil, ('could not read client state: %s'):format(tostring(state.error)))
        end

        local player = running(CORE) and exports[CORE]:GetPlayer(target) or nil

        if not player then
            return done(nil, ('no loaded character for source %d'):format(target))
        end

        local items = {}

        if running(INVENTORY) then
            for _, item in pairs(exports[INVENTORY]:GetInventoryItems(target) or {}) do
                items[#items + 1] = {
                    name = item.name,
                    count = item.count,
                    slot = item.slot,
                    metadata = next(item.metadata or {}) and SDMCP.sanitize(item.metadata) or nil,
                }
            end
        end

        done({
            takenAt = os.time(),
            citizenid = player.PlayerData.citizenid,
            coords = state.result?.coords,
            heading = state.result?.heading,
            health = state.result?.health,
            armour = state.result?.armour,
            job = player.PlayerData.job?.name,
            jobGrade = player.PlayerData.job?.grade?.level,
            cash = exports[CORE]:GetMoney(target, 'cash'),
            bank = exports[CORE]:GetMoney(target, 'bank'),
            items = items,
        })
    end, timeout)
end

--- Turn two item lists into what actually changed.
---
--- Counting by name rather than by slot on purpose: an item moving slot is not a
--- change anybody cares about, and reporting it as one would bury the gains and
--- losses that matter.
local function itemDelta(before, after)
    local counts = {}

    for _, item in ipairs(before) do counts[item.name] = (counts[item.name] or 0) - item.count end
    for _, item in ipairs(after) do counts[item.name] = (counts[item.name] or 0) + item.count end

    local gained, lost = {}, {}

    for name, delta in pairs(counts) do
        if delta > 0 then
            gained[#gained + 1] = { item = name, count = delta }
        elseif delta < 0 then
            lost[#lost + 1] = { item = name, count = -delta }
        end
    end

    table.sort(gained, function(a, b) return a.item < b.item end)
    table.sort(lost, function(a, b) return a.item < b.item end)

    return gained, lost
end

methods['server.snapshot'] = function(params, done)
    local action = params.action or 'save'
    local name = params.name or 'default'

    if action == 'list' then
        local out = {}

        for key, snapshot in pairs(snapshots) do
            out[#out + 1] = {
                name = key,
                takenAt = snapshot.takenAt,
                citizenid = snapshot.citizenid,
                itemCount = #snapshot.items,
                job = snapshot.job,
            }
        end

        return done({ ok = true, result = { snapshots = out, count = #out } })
    end

    if action == 'delete' then
        local existed = snapshots[name] ~= nil
        snapshots[name] = nil

        return done({ ok = true, result = { name = name, deleted = existed } })
    end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    if action == 'save' then
        if not needs(CORE, done) then return end

        return collectState(target, params.timeout, function(snapshot, err)
            if not snapshot then return done({ ok = false, error = err }) end

            snapshots[name] = snapshot

            done({
                ok = true,
                result = {
                    name = name,
                    coords = snapshot.coords,
                    job = snapshot.job,
                    itemCount = #snapshot.items,
                    cash = snapshot.cash,
                },
            })
        end)
    end

    --- What changed since the snapshot was taken.
    ---
    --- The most useful question in testing is "what did that action actually
    --- do", and nothing else here answers it: reading the world before and after
    --- by hand means knowing in advance what to look at, which is precisely what
    --- you do not know when something is behaving oddly.
    if action == 'diff' then
        local snapshot = snapshots[name]

        if not snapshot then
            return done({ ok = false, error = ('no snapshot named %q'):format(name) })
        end

        return collectState(target, params.timeout, function(current, err)
            if not current then return done({ ok = false, error = err }) end

            local changes = {}

            local function compare(field, before, after, threshold)
                if before == nil and after == nil then return end

                local changed = before ~= after

                if type(before) == 'number' and type(after) == 'number' and threshold then
                    changed = math.abs(after - before) > threshold
                end

                if changed then
                    changes[field] = { before = before, after = after, delta = (type(before) == 'number' and type(after) == 'number') and SDMCP.round(after - before) or nil }
                end
            end

            compare('cash', snapshot.cash, current.cash)
            compare('bank', snapshot.bank, current.bank)
            compare('health', snapshot.health, current.health)
            compare('armour', snapshot.armour, current.armour)
            compare('job', snapshot.job, current.job)
            compare('jobGrade', snapshot.jobGrade, current.jobGrade)

            -- A metre of drift is standing still, not moving. Without a
            -- threshold every diff reports a position change and the field
            -- becomes noise.
            if snapshot.coords and current.coords then
                local distance = math.sqrt(
                    (current.coords.x - snapshot.coords.x) ^ 2 +
                    (current.coords.y - snapshot.coords.y) ^ 2 +
                    (current.coords.z - snapshot.coords.z) ^ 2
                )

                if distance > (tonumber(params.moveThreshold) or 1.0) then
                    changes.position = { movedMetres = SDMCP.round(distance, 1), from = snapshot.coords, to = current.coords }
                end
            end

            local gained, lost = itemDelta(snapshot.items, current.items)

            done({
                ok = true,
                result = {
                    name = name,
                    secondsSince = os.time() - snapshot.takenAt,
                    changed = SDMCP.count(changes) > 0 or #gained > 0 or #lost > 0,
                    fields = SDMCP.count(changes) > 0 and changes or nil,
                    itemsGained = #gained > 0 and gained or nil,
                    itemsLost = #lost > 0 and lost or nil,
                },
            })
        end)
    end

    if action ~= 'restore' then
        return done({ ok = false, error = ('action must be save, diff, restore, list or delete - got %s'):format(tostring(action)) })
    end

    local snapshot = snapshots[name]

    if not snapshot then
        return done({ ok = false, error = ('no snapshot named %q'):format(name) })
    end

    local restored = {}

    if running(CORE) then
        if snapshot.job then
            exports[CORE]:SetJob(target, snapshot.job, snapshot.jobGrade or 0)
            restored.job = snapshot.job
        end

        exports[CORE]:SetMoney(target, 'cash', snapshot.cash or 0, 'sd-mcp restore')
        exports[CORE]:SetMoney(target, 'bank', snapshot.bank or 0, 'sd-mcp restore')
        restored.cash = snapshot.cash
    end

    if running(INVENTORY) and params.items ~= false then
        exports[INVENTORY]:ClearInventory(target)

        for _, item in ipairs(snapshot.items) do
            exports[INVENTORY]:AddItem(target, item.name, item.count, item.metadata, item.slot)
        end

        restored.items = #snapshot.items
    end

    if snapshot.coords and params.position ~= false then
        return SDMCP.dispatchClient(target, 'teleport', {
            x = snapshot.coords.x,
            y = snapshot.coords.y,
            z = snapshot.coords.z,
            heading = snapshot.heading,
        }, function(moved)
            restored.position = moved.ok

            done({ ok = true, result = { name = name, restored = restored } })
        end, params.timeout)
    end

    done({ ok = true, result = { name = name, restored = restored } })
end

-------------------------------------------------------------------------------
-- Statebag spying, server side
--
-- The same watcher as the client's, and worth having on both: the server sees
-- every replicated change whether or not anyone is connected, while the client
-- also sees local-only writes that never leave the machine.
-------------------------------------------------------------------------------

methods['server.watch_state'] = function(params, done)
    local result, err = SDMCP.watchState(params)

    if not result then return done({ ok = false, error = err }) end

    done({ ok = true, result = result })
end

-------------------------------------------------------------------------------
-- Entities, server side
--
-- Every other entity verb runs on a client, so world setup has needed somebody
-- connected. Under OneSync the server can create entities itself, which is what
-- lets a scenario build its own world before anyone joins - the single biggest
-- constraint on running any of this unattended.
-------------------------------------------------------------------------------

--- Wait for a server-created entity to actually exist *and be somewhere*.
---
--- Creation is deferred twice over. The native returns a handle before the
--- entity is real, and even once DoesEntityExist is true the position is still
--- the un-materialised sentinel - coordinates of -27648, which is the engine
--- saying "nowhere yet". Returning at the first stage reports a vehicle at the
--- corner of the world, so both stages have to be waited out.
---@param entity number
---@return boolean exists, boolean positioned
local function settle(entity)
    local exists = false

    for _ = 1, 60 do
        if DoesEntityExist(entity) then
            exists = true

            local coords = GetEntityCoords(entity)

            if math.abs(coords.x) < 20000 and math.abs(coords.y) < 20000 then
                return true, true
            end
        end

        Wait(25)
    end

    return exists, false
end

local ENTITY_KINDS = { vehicle = true, ped = true, object = true }

methods['server.entity'] = function(params, done)
    local action = params.action or 'list'

    if action == 'list' then
        local kind = params.kind
        local out = {}

        local pools = {
            vehicle = SDMCP.try(GetAllVehicles) or {},
            ped = SDMCP.try(GetAllPeds) or {},
            object = SDMCP.try(GetAllObjects) or {},
        }

        local origin
        if params.x and params.y then
            origin = vector3(tonumber(params.x) + 0.0, tonumber(params.y) + 0.0, tonumber(params.z) or 0.0)
        end

        local radius = tonumber(params.radius)
        local limit = math.min(tonumber(params.limit) or 40, 300)

        for poolKind, entities in pairs(pools) do
            if not kind or kind == poolKind then
                for _, entity in ipairs(entities) do
                    if DoesEntityExist(entity) then
                        local coords = GetEntityCoords(entity)
                        local distance = origin and #(origin - coords) or nil

                        if not radius or not distance or distance <= radius then
                            out[#out + 1] = {
                                kind = poolKind,
                                entity = entity,
                                netId = NetworkGetNetworkIdFromEntity(entity),
                                model = GetEntityModel(entity) & 0xFFFFFFFF,
                                coords = { x = SDMCP.round(coords.x), y = SDMCP.round(coords.y), z = SDMCP.round(coords.z) },
                                heading = SDMCP.round(GetEntityHeading(entity)),
                                distance = distance and SDMCP.round(distance, 1) or nil,
                                owner = SDMCP.try(NetworkGetEntityOwner, entity),
                                plate = poolKind == 'vehicle' and SDMCP.try(GetVehicleNumberPlateText, entity) or nil,
                            }
                        end
                    end
                end
            end
        end

        if origin then
            table.sort(out, function(a, b) return (a.distance or 0) < (b.distance or 0) end)
        end

        local trimmed = {}
        for index = 1, math.min(#out, limit) do trimmed[index] = out[index] end

        return done({ ok = true, result = { total = #out, returned = #trimmed, entities = trimmed } })
    end

    if action == 'delete' then
        local netId = tonumber(params.netId)
        local entity = netId and NetworkGetEntityFromNetworkId(netId) or tonumber(params.entity)

        if not entity or entity == 0 or not DoesEntityExist(entity) then
            return done({ ok = false, error = 'no such entity - pass netId or entity' })
        end

        DeleteEntity(entity)

        return done({ ok = true, result = { deleted = not DoesEntityExist(entity) } })
    end

    if action == 'move' then
        local netId = tonumber(params.netId)
        local entity = netId and NetworkGetEntityFromNetworkId(netId) or tonumber(params.entity)

        if not entity or entity == 0 or not DoesEntityExist(entity) then
            return done({ ok = false, error = 'no such entity - pass netId or entity' })
        end

        SetEntityCoords(entity, tonumber(params.x) + 0.0, tonumber(params.y) + 0.0, tonumber(params.z) + 0.0)

        if params.heading then SetEntityHeading(entity, tonumber(params.heading) + 0.0) end

        local coords = GetEntityCoords(entity)

        return done({
            ok = true,
            result = { netId = NetworkGetNetworkIdFromEntity(entity), coords = { x = SDMCP.round(coords.x), y = SDMCP.round(coords.y), z = SDMCP.round(coords.z) } },
        })
    end

    if action ~= 'create' then
        return done({ ok = false, error = ('action must be create, delete, move or list - got %s'):format(tostring(action)) })
    end

    local kind = params.kind or 'object'

    if not ENTITY_KINDS[kind] then
        return done({ ok = false, error = ('kind must be vehicle, ped or object - got %s'):format(tostring(kind)) })
    end

    if type(params.model) ~= 'string' and type(params.model) ~= 'number' then
        return done({ ok = false, error = 'model is required' })
    end

    local x, y, z = tonumber(params.x), tonumber(params.y), tonumber(params.z)

    if not x or not y or not z then
        return done({ ok = false, error = 'x, y and z are required - the server has no camera to spawn in front of' })
    end

    local model = type(params.model) == 'number' and params.model or joaat(params.model)
    local heading = tonumber(params.heading) or 0.0

    -- A thread, because settle() has to Wait and the HTTP handler this runs
    -- inside is not a context where yielding is safe.
    CreateThread(function()
        local entity

        if kind == 'vehicle' then
            entity = CreateVehicle(model, x, y, z, heading, true, false)
        elseif kind == 'ped' then
            entity = CreatePed(tonumber(params.pedType) or 4, model, x, y, z, heading, true, false)
        else
            entity = CreateObject(model, x, y, z, true, false, false)
        end

        if not entity or entity == 0 then
            return done({
                ok = false,
                error = ('creating a %s failed - the model is probably invalid, or OneSync is off'):format(kind),
                hint = 'server-side entity creation needs OneSync; check the onesync convar',
            })
        end

        local exists, positioned = settle(entity)

        -- Server-created entities do not reliably materialise on every OneSync
        -- setup. Observed here: the handle is valid, the entity is in
        -- GetAllVehicles, and its position stays at the -27648 sentinel because
        -- no client ever takes ownership - which needs a position, which it does
        -- not have. Sometimes it is then culled outright. Rather than return a
        -- handle to something that is nowhere and may not survive the next tick,
        -- say so and name the tool that does work.
        if not exists then
            return done({
                ok = false,
                error = ('the %s was created server-side but did not survive - this server culls unowned entities'):format(kind),
                hint = 'use spawn_vehicle / spawn_ped / place instead, which create client-side and always work when someone is connected',
            })
        end

        SetEntityCoords(entity, x, y, z)
        SetEntityHeading(entity, heading)
        Wait(150)

        local placed = GetEntityCoords(entity)

        if math.abs(placed.x) > 20000 then
            DeleteEntity(entity)

            return done({
                ok = false,
                error = ('the %s was created but the engine never placed it (still at the un-materialised sentinel), so it has been deleted again'):format(kind),
                hint = 'server-side creation needs a client to take ownership, and ownership needs a position. Use spawn_vehicle / spawn_ped / place, which create client-side.',
            })
        end
        if params.frozen then FreezeEntityPosition(entity, true) end

        for key, value in pairs(params.state or {}) do
            Entity(entity).state:set(key, value, true)
        end

        local coords = GetEntityCoords(entity)

        done({
            ok = true,
            result = {
                kind = kind,
                entity = entity,
                netId = NetworkGetNetworkIdFromEntity(entity),
                model = params.model,
                coords = { x = SDMCP.round(coords.x), y = SDMCP.round(coords.y), z = SDMCP.round(coords.z) },
                heading = SDMCP.round(GetEntityHeading(entity)),
                positioned = positioned,
                note = positioned
                    and 'created server-side, so it exists with nobody connected'
                    or 'created, but the engine had not placed it before the position was forced - verify with action list',
            },
        })
    end)
end

-------------------------------------------------------------------------------
-- Health and performance
-------------------------------------------------------------------------------

--- Server-side vitals, including entity counts that need no client at all.
methods['server.perf'] = function(params, done)
    local started = GetGameTimer()

    -- Scheduling a zero-delay timer and measuring how late it fires is a crude
    -- but honest tick-lag reading: on a healthy server it lands within a frame,
    -- and on a hitching one it does not.
    SetTimeout(0, function()
        local lag = GetGameTimer() - started

        local vehicles = SDMCP.try(GetAllVehicles) or {}
        local peds = SDMCP.try(GetAllPeds) or {}
        local objects = SDMCP.try(GetAllObjects) or {}

        local resources, started_count = GetNumResources(), 0

        for index = 0, resources - 1 do
            local name = GetResourceByFindIndex(index)
            if name and GetResourceState(name) == 'started' then started_count = started_count + 1 end
        end

        done({
            ok = true,
            result = {
                players = #GetPlayers(),
                maxPlayers = GetConvarInt('sv_maxclients', 48),
                tickLagMs = lag,
                entities = { vehicles = #vehicles, peds = #peds, objects = #objects },
                resources = { total = resources, started = started_count },
                hostname = GetConvar('sv_hostname', ''),
                gameBuild = GetConvar('sv_enforceGameBuild', 'default'),
                onesync = GetConvar('onesync', 'off'),
                uptimeSeconds = math.floor(GetGameTimer() / 1000),
            },
        })
    end)
end
