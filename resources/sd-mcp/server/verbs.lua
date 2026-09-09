--- Every RPC method sd-mcp exposes.
---
--- Verbs are thin on purpose. Each one resolves a target, calls the framework's
--- real API, and returns a plain table. Anything not covered here is reachable
--- through server.eval / client.eval, so this list is a convenience layer, not a
--- ceiling.

local RESOURCE = GetCurrentResourceName()
local methods = SDMCP.methods

local INVENTORY = 'ox_inventory'
local CORE = 'qbx_core'

---@param name string
---@return boolean
local function running(name)
    return GetResourceState(name) == 'started'
end

--- Guard a verb that needs a resource which may not be installed, so the caller
--- gets "ox_inventory is not started" instead of a raw export nil-index crash.
---@param resource string
---@param done fun(result: table)
---@return boolean available
local function needs(resource, done)
    if running(resource) then return true end

    done({ ok = false, error = ('%s is not started - this verb needs it'):format(resource) })

    return false
end

-------------------------------------------------------------------------------
-- Client passthrough
-------------------------------------------------------------------------------

--- Build a method that resolves a target and forwards straight to a client op.
---@param op string
---@return fun(params: table, done: fun(result: table))
local function clientOp(op)
    return function(params, done)
        local target, err = SDMCP.resolveTarget(params.target)
        if not target then return done({ ok = false, error = err }) end

        SDMCP.dispatchClient(target, op, params, done, params.timeout)
    end
end

methods['client.eval'] = clientOp('eval')
methods['client.state'] = clientOp('state')
methods['client.coords'] = clientOp('coords')
methods['client.teleport'] = clientOp('teleport')
methods['client.spawn_vehicle'] = clientOp('spawn_vehicle')
methods['client.delete_vehicle'] = clientOp('delete_vehicle')
methods['client.fire_event'] = clientOp('fire_event')
methods['client.fire_server_event'] = clientOp('fire_server_event')
methods['client.get_state'] = clientOp('get_state')
methods['client.heal'] = clientOp('heal')

-- Long-running and world-scanning ops. Everything that outlives a single
-- dispatch deadline returns a job id here and is collected with client.job_poll.
methods['client.exec_async'] = clientOp('exec_async')
methods['client.job_poll'] = clientOp('job_poll')
methods['client.job_list'] = clientOp('job_list')
methods['client.wait_for'] = clientOp('wait_for')
methods['client.goto_coord'] = clientOp('goto_coord')
methods['client.find_entities'] = clientOp('find_entities')
methods['client.spawn_ped'] = clientOp('spawn_ped')
methods['client.player_attack'] = clientOp('player_attack')
methods['client.delete_entity'] = clientOp('delete_entity')
methods['client.nui_state'] = clientOp('nui_state')
methods['client.ox_callback'] = clientOp('ox_callback')
methods['client.watch_events'] = clientOp('watch_events')
methods['client.watch_poll'] = clientOp('watch_poll')
methods['client.watch_clear'] = clientOp('watch_clear')
methods['client.watch_state'] = clientOp('watch_state')

-- World inspection and presentation. `client.world` is deliberately absent:
-- server/data.lua owns that name so it can route time and weather through the
-- sync resource, and only falls back to the client op when there is none.
methods['client.camera'] = clientOp('camera')
methods['client.marker'] = clientOp('marker')
methods['client.raycast'] = clientOp('raycast')
methods['client.entity_info'] = clientOp('entity_info')
methods['client.model_check'] = clientOp('model_check')
methods['client.kvp'] = clientOp('kvp')
methods['client.perf'] = clientOp('perf')

-- Entities and interaction.
methods['client.vehicle'] = clientOp('vehicle')
methods['client.ped'] = clientOp('ped')
methods['client.weapon'] = clientOp('weapon')
methods['client.interact'] = clientOp('interact')
methods['client.export_call'] = clientOp('export_call')

-- Building and measuring.
methods['client.scene'] = clientOp('scene')
methods['client.place'] = clientOp('place')
methods['client.stress'] = clientOp('stress')

-------------------------------------------------------------------------------
-- Server execution
-------------------------------------------------------------------------------

methods['server.eval'] = function(params, done)
    if type(params.code) ~= 'string' then
        return done({ ok = false, error = 'code must be a string' })
    end

    done(SDMCP.runChunk(params.code, '@sd-mcp:server_eval'))
end

methods['server.fire_event'] = function(params, done)
    if type(params.name) ~= 'string' then
        return done({ ok = false, error = 'name must be a string' })
    end

    local args = params.args or {}

    if params.target then
        local target, err = SDMCP.resolveTarget(params.target)
        if not target then return done({ ok = false, error = err }) end

        TriggerClientEvent(params.name, target, table.unpack(args))

        return done({ ok = true, result = { fired = params.name, to = target } })
    end

    TriggerEvent(params.name, table.unpack(args))

    done({ ok = true, result = { fired = params.name, to = 'server' } })
end

-------------------------------------------------------------------------------
-- Lifecycle
-------------------------------------------------------------------------------

local RESOURCE_ACTIONS = { restart = true, start = true, stop = true, ensure = true }

methods['server.resource'] = function(params, done)
    local name = params.name
    local action = params.action or 'restart'

    if type(name) ~= 'string' then
        return done({ ok = false, error = 'name must be a string' })
    end

    -- Both of these feed ExecuteCommand, so they are validated rather than
    -- trusted: a name containing a space or semicolon would otherwise smuggle a
    -- second console command in behind the first.
    if not name:match('^[%w_%-%.]+$') then
        return done({ ok = false, error = ('illegal resource name: %s'):format(name) })
    end

    if not RESOURCE_ACTIONS[action] then
        return done({ ok = false, error = ('action must be one of restart/start/stop/ensure, got: %s'):format(tostring(action)) })
    end

    local state = GetResourceState(name)
    if state == 'missing' or state == 'unknown' then
        return done({ ok = false, error = ('no such resource: %s'):format(name) })
    end

    -- Natives rather than ExecuteCommand. Console commands are gated by ACE,
    -- and a resource principal has no `command.restart` unless someone adds an
    -- add_ace line - so ExecuteCommand was being silently denied while this verb
    -- still reported the before/after state and looked like a success. Natives
    -- carry no ACE check, and they let the outcome actually be verified.
    local function apply()
        if action == 'stop' then
            StopResource(name)
        elseif action == 'start' or action == 'ensure' then
            StartResource(name)
        else
            StopResource(name)
            StartResource(name)
        end
    end

    -- Restarting ourselves cannot be done from here at all.
    --
    -- Three routes were tried and all three crash the server: StopResource then
    -- StartResource inline (silently does nothing, because the stop ends this
    -- Lua state before the next line), ExecuteCommand from the request (an
    -- assertion in ScriptHost.cpp, because the stop happens while the HTTP
    -- response is still referenced), and ExecuteCommand from our own deferred
    -- timer (the restart appears to succeed, then SIGSEGV). The common factor is
    -- that something belonging to this resource is executing when it is torn
    -- down. So the work is handed to a resource that is not this one.
    if name == RESOURCE then
        if GetResourceState('sd-mcp-reloader') ~= 'started' then
            return done({
                ok = false,
                error = 'sd-mcp cannot restart itself - doing so crashes the server',
                hint = 'start sd-mcp-reloader (restart_resource sd-mcp-reloader, action start) and try again, or restart the server from txAdmin',
            })
        end

        TriggerEvent('sd-mcp:reload', action)

        return done({
            ok = true,
            result = {
                resource = name,
                action = action,
                note = 'handed to sd-mcp-reloader; the bridge is unreachable for about two seconds, then answers again',
            },
        })
    end

    apply()

    -- Resource state changes are not synchronous; a short settle gives an
    -- accurate after-state instead of echoing back the state we started with.
    SetTimeout(500, function()
        local after = GetResourceState(name)
        local expected = action == 'stop' and 'stopped' or 'started'
        local changed = action == 'restart' or after ~= state

        done({
            ok = after == expected,
            error = after ~= expected
                and ('%s %s left it in state %q, expected %q'):format(action, name, after, expected)
                or nil,
            result = {
                resource = name,
                action = action,
                stateBefore = state,
                state = after,
                verified = after == expected,
                changed = changed,
            },
        })
    end)
end

methods['server.resources'] = function(params, done)
    local filter = params.filter
    local out = {}

    for i = 0, GetNumResources() - 1 do
        local name = GetResourceByFindIndex(i)

        if name and (not filter or name:find(filter, 1, true)) then
            out[#out + 1] = {
                name = name,
                state = GetResourceState(name),
                version = GetResourceMetadata(name, 'version', 0),
            }
        end
    end

    table.sort(out, function(a, b) return a.name < b.name end)

    done({ ok = true, result = out })
end

methods['server.command'] = function(params, done)
    if type(params.command) ~= 'string' then
        return done({ ok = false, error = 'command must be a string' })
    end

    -- ExecuteCommand is synchronous, so a command that stops this resource tears
    -- down the runtime in the middle of the request that asked for it. That is
    -- an assertion failure in the scripting core and a full server crash, which
    -- is exactly how this guard was earned. server.resource defers the same
    -- work until after the response has been flushed, so it is safe there.
    local verb, subject = params.command:match('^%s*(%a+)%s+([%w_%-%.]+)')

    if subject == RESOURCE and (verb == 'stop' or verb == 'restart' or verb == 'ensure' or verb == 'refresh') then
        return done({
            ok = false,
            error = ('%q would stop sd-mcp from inside its own request handler and crash the server'):format(params.command),
            hint = 'use the restart_resource tool instead - it responds first and defers the restart',
        })
    end

    ExecuteCommand(params.command)

    -- Console output is not capturable from here; the MCP reads it back out of
    -- the server log instead.
    done({ ok = true, result = { executed = params.command, note = 'read output via get_server_errors / server log' } })
end

-------------------------------------------------------------------------------
-- Players
-------------------------------------------------------------------------------

methods['server.players'] = function(_, done)
    local out = {}

    -- Which source is the automation client, so a caller can tell the two
    -- instances apart. Names and identifiers cannot: both clients run on the
    -- same Rockstar account.
    local bots = {}
    for _, entry in ipairs(SDMCP.instances()) do
        if entry.bot then bots[entry.source] = true end
    end

    for _, id in ipairs(GetPlayers()) do
        local src = tonumber(id)
        local entry = {
            source = src,
            name = GetPlayerName(src),
            ping = GetPlayerPing(src),
            bot = bots[src] and true or false,
        }

        if running(CORE) then
            local player = exports[CORE]:GetPlayer(src)

            if player then
                entry.citizenid = player.PlayerData.citizenid
                entry.charName = ('%s %s'):format(
                    player.PlayerData.charinfo?.firstname or '?',
                    player.PlayerData.charinfo?.lastname or '?'
                )
                entry.job = player.PlayerData.job?.name
                entry.jobGrade = player.PlayerData.job?.grade?.level
                entry.gang = player.PlayerData.gang?.name
                entry.cash = player.PlayerData.money?.cash
                entry.bank = player.PlayerData.money?.bank
            end
        end

        out[#out + 1] = entry
    end

    done({ ok = true, result = out })
end

methods['server.player_data'] = function(params, done)
    if not needs(CORE, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    local player = exports[CORE]:GetPlayer(target)
    if not player then
        return done({ ok = false, error = ('%s has no loaded character for source %d'):format(CORE, target) })
    end

    done({ ok = true, result = SDMCP.sanitize(player.PlayerData) })
end

methods['server.set_job'] = function(params, done)
    if not needs(CORE, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    if type(params.name) ~= 'string' then
        return done({ ok = false, error = 'name must be a string' })
    end

    local grade = tonumber(params.grade) or 0
    local applied = exports[CORE]:SetJob(target, params.name, grade)

    if not applied then
        return done({ ok = false, error = ('SetJob refused "%s" grade %d - job or grade probably does not exist'):format(params.name, grade) })
    end

    if params.duty ~= nil then
        exports[CORE]:SetJobDuty(target, params.duty and true or false)
    end

    done({ ok = true, result = { target = target, job = params.name, grade = grade } })
end

methods['server.set_money'] = function(params, done)
    if not needs(CORE, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    local moneyType = params.moneyType or 'cash'
    local amount = tonumber(params.amount)

    if not amount then return done({ ok = false, error = 'amount must be numeric' }) end

    local current = exports[CORE]:GetMoney(target, moneyType)
    if not current then
        return done({ ok = false, error = ('unknown money type: %s'):format(tostring(moneyType)) })
    end

    local action = params.action or 'set'
    local target_amount

    -- Everything routes through SetMoney so the three actions share one code
    -- path and cannot disagree about clamping at zero.
    if action == 'set' then
        target_amount = amount
    elseif action == 'add' then
        target_amount = current + amount
    elseif action == 'remove' then
        target_amount = math.max(0, current - amount)
    else
        return done({ ok = false, error = ('action must be set/add/remove, got: %s'):format(tostring(action)) })
    end

    exports[CORE]:SetMoney(target, moneyType, target_amount, 'sd-mcp')

    done({
        ok = true,
        result = { target = target, moneyType = moneyType, before = current, after = target_amount },
    })
end

-------------------------------------------------------------------------------
-- Inventory
-------------------------------------------------------------------------------

methods['server.give_item'] = function(params, done)
    if not needs(INVENTORY, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    if type(params.name) ~= 'string' then
        return done({ ok = false, error = 'name must be a string' })
    end

    local count = tonumber(params.count) or 1
    local success, response = exports[INVENTORY]:AddItem(target, params.name, count, params.metadata)

    if not success then
        return done({
            ok = false,
            error = ('AddItem failed: %s'):format(tostring(response)),
            hint = 'usually an unknown item name or a full inventory',
        })
    end

    done({
        ok = true,
        result = {
            target = target,
            item = params.name,
            count = count,
            total = exports[INVENTORY]:Search(target, 'count', params.name),
        },
    })
end

methods['server.remove_item'] = function(params, done)
    if not needs(INVENTORY, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    if type(params.name) ~= 'string' then
        return done({ ok = false, error = 'name must be a string' })
    end

    local count = tonumber(params.count) or 1
    local success = exports[INVENTORY]:RemoveItem(target, params.name, count, params.metadata)

    done({
        ok = success and true or false,
        result = success and {
            target = target,
            item = params.name,
            removed = count,
            remaining = exports[INVENTORY]:Search(target, 'count', params.name),
        } or nil,
        error = not success and ('RemoveItem failed for %s - player may not have %d'):format(params.name, count) or nil,
    })
end

methods['server.inventory'] = function(params, done)
    if not needs(INVENTORY, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    local items = exports[INVENTORY]:GetInventoryItems(target)
    if not items then
        return done({ ok = false, error = ('no inventory for source %d'):format(target) })
    end

    -- Collapsed to name/count/slot because a raw ox inventory dump is mostly
    -- metadata noise and would swamp the response.
    local out = {}
    for _, item in pairs(items) do
        out[#out + 1] = {
            name = item.name,
            count = item.count,
            slot = item.slot,
            metadata = next(item.metadata or {}) and SDMCP.sanitize(item.metadata) or nil,
        }
    end

    table.sort(out, function(a, b) return (a.slot or 0) < (b.slot or 0) end)

    done({ ok = true, result = out })
end

methods['server.clear_inventory'] = function(params, done)
    if not needs(INVENTORY, done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    exports[INVENTORY]:ClearInventory(target, params.keep)

    done({ ok = true, result = { target = target, cleared = true } })
end

-------------------------------------------------------------------------------
-- Observation
-------------------------------------------------------------------------------

methods['server.screenshot'] = function(params, done)
    if not needs('screencapture', done) then return end

    local target, err = SDMCP.resolveTarget(params.target)
    if not target then return done({ ok = false, error = err }) end

    local encoding = params.encoding or 'jpg'

    exports.screencapture:serverCapture(
        tostring(target),
        {
            encoding = encoding,
            -- Capped well below native res: the image is going into a model
            -- context where cost scales with pixels, and 720p is plenty to read
            -- a menu or confirm a prop spawned.
            maxWidth = tonumber(params.maxWidth) or 1280,
            maxHeight = tonumber(params.maxHeight) or 720,
        },
        function(data)
            if not data then
                return done({ ok = false, error = 'screencapture returned no data - is the player fully loaded in?' })
            end

            done({ ok = true, result = { encoding = encoding, target = target, data = data } })
        end,
        'base64'
    )
end

-------------------------------------------------------------------------------
-- Bot readiness
-------------------------------------------------------------------------------

--- The dedicated automation character.
---
--- It gets its own character rather than borrowing a human one because both
--- clients run on the same Rockstar account: qbx_core keys characters off
--- `license2`, so the bot can see - and load - the same rows a human plays. Two
--- clients holding one citizenid means two PlayerData tables and two sets of
--- statebags racing over a single database row.
local BOT_FIRSTNAME = GetConvar('sd_mcp_bot_firstname', 'Claude')
local BOT_LASTNAME = GetConvar('sd_mcp_bot_lastname', 'Bot')
local BOT_CID = GetConvarInt('sd_mcp_bot_cid', 4)

local FIND_BOT_CHARACTER = [[
    SELECT citizenid FROM players
    WHERE license = ?
      AND JSON_UNQUOTE(JSON_EXTRACT(charinfo, '$.firstname')) = ?
      AND JSON_UNQUOTE(JSON_EXTRACT(charinfo, '$.lastname')) = ?
    LIMIT 1
]]

--- Take the bot from "connected" to "standing in the world, ready to be driven".
---
--- Idempotent: safe to call when it is already logged in and already spawned,
--- which makes it the right first step of any scenario.
---
--- The four findings this encodes, each of which cost real time to establish:
---   * `Login` is a qbx_core export, so a character can be loaded server-side
---     with no character-select UI in the loop at all.
---   * The per-license slot cap lives in `config.characters` and is enforced by
---     that UI - `Login` does not check it - so a dedicated bot slot needs no
---     config edit and no qbx_core restart.
---   * qbx_spawn's confirm is `IsControlJustReleased(0, 191)` on a scaleform,
---     drivable from client Lua without window focus.
---   * Skipping the UI leaves its ox_lib menu holding NUI focus and its preview
---     camera rendering, so both have to be cleared afterwards.
methods['server.bot_ready'] = function(params, done)
    if not needs(CORE, done) then return end

    local target, err = SDMCP.resolveTarget(params.target or 'bot')
    if not target then return done({ ok = false, error = err }) end

    -- Overridable per call so the create path stays reachable once the character
    -- exists. Without this the first successful run is the only one that ever
    -- exercises creation, and the branch rots untested.
    local firstname = type(params.firstname) == 'string' and params.firstname or BOT_FIRSTNAME
    local lastname = type(params.lastname) == 'string' and params.lastname or BOT_LASTNAME
    local cid = tonumber(params.cid) or BOT_CID

    local steps = {}

    --- Put the ped in the world and clear the leftover UI, then report.
    ---
    --- `announceLoad` must be true only when this call actually performed the
    --- login: OnPlayerLoaded is a once-per-session signal, and firing it again on
    --- an already-loaded character makes every listener re-initialise.
    ---@param citizenid string?
    ---@param announceLoad boolean
    local function finishSpawn(citizenid, announceLoad)
        -- A fixed spawn point, not the persisted position.
        --
        -- Deterministic placement is worth more than resuming: a scenario that
        -- runs twice needs the second run to start where the first did. It also
        -- breaks a genuine failure loop - if the bot is ever logged out while
        -- stuck somewhere useless (a character-select interior, under the map),
        -- that position is what gets persisted, and restoring it faithfully means
        -- every future spawn lands back in the broken place.
        local spawn = {
            x = tonumber(params.x) or GetConvarInt('sd_mcp_bot_spawn_x', 215),
            y = tonumber(params.y) or GetConvarInt('sd_mcp_bot_spawn_y', -810),
            z = tonumber(params.z) or GetConvarInt('sd_mcp_bot_spawn_z', 31),
            heading = tonumber(params.heading) or 0.0,
        }

        SDMCP.dispatchClient(target, 'finish_spawn', {
            announceLoad = announceLoad,
            x = spawn.x,
            y = spawn.y,
            z = spawn.z,
            heading = spawn.heading,
        }, function(result)
            steps[#steps + 1] = result.ok and 'spawn completed' or ('spawn step failed: ' .. tostring(result.error))

            done({
                ok = result.ok,
                error = result.error,
                result = {
                    source = target,
                    citizenid = citizenid,
                    steps = steps,
                    spawn = result.result,
                },
            })
        end, params.timeout or 30000)
    end

    local existing = exports[CORE]:GetPlayer(target)

    if existing then
        steps[#steps + 1] = 'already logged in'
        return finishSpawn(existing.PlayerData.citizenid, false)
    end

    local license = GetPlayerIdentifierByType(target, 'license2')
        or GetPlayerIdentifierByType(target, 'license')

    if not license then
        return done({ ok = false, error = ('player %d has no license identifier'):format(target) })
    end

    if not needs('oxmysql', done) then return end

    exports.oxmysql:single(FIND_BOT_CHARACTER, { license, firstname, lastname }, function(row, sqlErr)
        if sqlErr then
            return done({ ok = false, error = ('mysql: %s'):format(tostring(
                type(sqlErr) == 'table' and (sqlErr.message or json.encode(sqlErr)) or sqlErr
            )) })
        end

        local citizenid = row and row.citizenid

        if citizenid then
            steps[#steps + 1] = ('found bot character %s'):format(citizenid)

            if not exports[CORE]:Login(target, citizenid) then
                return done({ ok = false, error = ('Login failed for %s'):format(citizenid) })
            end

            steps[#steps + 1] = 'logged in'

            return finishSpawn(citizenid, true)
        end

        steps[#steps + 1] = ('no %s %s character on this license - creating one'):format(firstname, lastname)

        local created = exports[CORE]:Login(target, nil, {
            charinfo = {
                firstname = firstname,
                lastname = lastname,
                birthdate = '2000-01-01',
                gender = 0,
                nationality = 'American',
                backstory = 'sd-mcp automation client',
                cid = cid,
            },
        })

        if not created then
            return done({ ok = false, error = 'character creation failed' })
        end

        local player = exports[CORE]:GetPlayer(target)
        local newId = player and player.PlayerData.citizenid

        -- Note: this path deliberately does not hand out starter items. The
        -- qbx_core callback does, but a clean inventory makes `snapshot`/`diff`
        -- assertions mean what they say.
        steps[#steps + 1] = ('created %s'):format(tostring(newId))

        finishSpawn(newId, true)
    end)
end
