--- Client half of the sd-mcp bridge.
---
--- The server never talks to the game world directly - it dispatches a named
--- op here, this file runs it on the local ped, and the result travels back up
--- the same job id. Every handler returns `result, err` so a predictable
--- failure (bad model, no vehicle) reads differently from a Lua crash.

--- Ops registered here; world.lua and entities.lua register into the same table.
local Methods = SDMCP.ops

local function ped()
    return PlayerPedId()
end

SDMCP.ped = ped

--- Resolve the entity that should actually be moved. Teleporting a ped that is
--- sitting in a car leaves the car behind and ragdolls the player through the
--- map, so the vehicle is the real target whenever there is one.
---@return number entity, boolean inVehicle
local function movableEntity()
    local playerPed = ped()
    local vehicle = GetVehiclePedIsIn(playerPed, false)

    if vehicle ~= 0 and GetPedInVehicleSeat(vehicle, -1) == playerPed then
        return vehicle, true
    end

    return playerPed, false
end

---@param hash number
---@param timeoutMs? number
---@return boolean
local function loadModel(hash, timeoutMs)
    if HasModelLoaded(hash) then return true end

    RequestModel(hash)

    local deadline = GetGameTimer() + (timeoutMs or 10000)
    while not HasModelLoaded(hash) do
        if GetGameTimer() > deadline then return false end
        Wait(10)
    end

    return true
end

SDMCP.loadModel = loadModel
SDMCP.movableEntity = movableEntity

-------------------------------------------------------------------------------
-- Ops
-------------------------------------------------------------------------------

--- Arbitrary client-side Lua. The escape hatch that keeps the tool surface from
--- having to grow a verb for every one-off check.
Methods.eval = function(args)
    if type(args.code) ~= 'string' then return nil, 'code must be a string' end

    return SDMCP.runChunk(args.code, '@sd-mcp:client_eval')
end

--- A snapshot broad enough to orient from without a screenshot.
Methods.state = function()
    local playerPed = ped()
    local coords = GetEntityCoords(playerPed)
    local vehicle = GetVehiclePedIsIn(playerPed, false)

    local state = {
        serverId = GetPlayerServerId(PlayerId()),
        coords = coords,
        heading = GetEntityHeading(playerPed),
        health = GetEntityHealth(playerPed),
        maxHealth = GetEntityMaxHealth(playerPed),
        armour = GetPedArmour(playerPed),
        dead = IsEntityDead(playerPed),
        model = GetEntityModel(playerPed),
        interior = GetInteriorFromEntity(playerPed),
        routingBucket = nil,
        streetName = nil,
        zone = GetLabelText(GetNameOfZone(coords.x, coords.y, coords.z)),
        inVehicle = vehicle ~= 0,
        weapon = GetSelectedPedWeapon(playerPed),
    }

    local streetHash = GetStreetNameAtCoord(coords.x, coords.y, coords.z)
    if streetHash and streetHash ~= 0 then
        state.streetName = GetStreetNameFromHashKey(streetHash)
    end

    if vehicle ~= 0 then
        state.vehicle = {
            netId = NetworkGetNetworkIdFromEntity(vehicle),
            model = GetEntityModel(vehicle),
            plate = GetVehicleNumberPlateText(vehicle),
            engineHealth = GetVehicleEngineHealth(vehicle),
            bodyHealth = GetVehicleBodyHealth(vehicle),
            speedKmh = GetEntitySpeed(vehicle) * 3.6,
            driver = GetPedInVehicleSeat(vehicle, -1) == playerPed,
        }
    end

    return state
end

Methods.coords = function()
    local playerPed = ped()
    local coords = GetEntityCoords(playerPed)

    return {
        coords = coords,
        heading = GetEntityHeading(playerPed),
        -- Pre-formatted because this is nearly always destined for a config file.
        vector4 = ('vector4(%.2f, %.2f, %.2f, %.2f)'):format(coords.x, coords.y, coords.z, GetEntityHeading(playerPed)),
    }
end

Methods.teleport = function(args)
    local x, y = tonumber(args.x), tonumber(args.y)
    if not x or not y then return nil, 'x and y are required' end

    local entity = movableEntity()
    local z = tonumber(args.z)

    -- Without a z we have to guess, and the ground is only queryable once the
    -- surrounding cell is streamed in. Land high, let the world load, then drop.
    if not z then
        SetEntityCoords(entity, x, y, 1000.0, false, false, false, false)

        local found, groundZ = false, 0.0
        for _ = 1, 40 do
            Wait(50)
            found, groundZ = GetGroundZFor_3dCoord(x, y, 1000.0, false)
            if found then break end
        end

        z = found and (groundZ + 1.0) or 100.0
    end

    SetEntityCoords(entity, x, y, z, false, false, false, false)

    if args.heading then
        SetEntityHeading(entity, tonumber(args.heading) + 0.0)
    end

    -- Give the engine a frame to settle before reporting where we landed,
    -- otherwise the reported coords are the pre-teleport ones.
    Wait(100)

    local landed = GetEntityCoords(ped())

    return { coords = landed, guessedGround = args.z == nil }
end

Methods.spawn_vehicle = function(args)
    if not args.model then return nil, 'model is required' end

    local hash = type(args.model) == 'number' and args.model or joaat(args.model)

    if not IsModelInCdimage(hash) or not IsModelAVehicle(hash) then
        return nil, ('not a valid vehicle model: %s'):format(tostring(args.model))
    end

    if not loadModel(hash) then
        return nil, ('timed out loading model: %s'):format(tostring(args.model))
    end

    local playerPed = ped()
    local coords = GetEntityCoords(playerPed)
    local heading = args.heading and (tonumber(args.heading) + 0.0) or GetEntityHeading(playerPed)

    local vehicle = CreateVehicle(hash, coords.x, coords.y, coords.z, heading, true, false)
    SetModelAsNoLongerNeeded(hash)

    if vehicle == 0 then return nil, 'CreateVehicle returned 0' end

    SetVehicleHasBeenOwnedByPlayer(vehicle, true)
    SetNetworkIdCanMigrate(NetworkGetNetworkIdFromEntity(vehicle), true)

    if args.warp ~= false then
        TaskWarpPedIntoVehicle(playerPed, vehicle, -1)
    end

    return {
        netId = NetworkGetNetworkIdFromEntity(vehicle),
        entity = vehicle,
        plate = GetVehicleNumberPlateText(vehicle),
        model = args.model,
    }
end

Methods.delete_vehicle = function(args)
    local vehicle

    if args.netId then
        local netId = tonumber(args.netId)
        if not netId then return nil, ('netId must be numeric, got: %s'):format(tostring(args.netId)) end

        vehicle = NetworkGetEntityFromNetworkId(netId)
    else
        vehicle = GetVehiclePedIsIn(ped(), false)
    end

    if not vehicle or vehicle == 0 or not DoesEntityExist(vehicle) then
        return nil, 'no vehicle to delete'
    end

    SetEntityAsMissionEntity(vehicle, true, true)
    DeleteVehicle(vehicle)

    return { deleted = not DoesEntityExist(vehicle) }
end

--- Fire an event on the client, as if a server script had sent it. The main way
--- to poke a resource's client entry point without walking to a target zone.
Methods.fire_event = function(args)
    if type(args.name) ~= 'string' then return nil, 'name must be a string' end

    TriggerEvent(args.name, table.unpack(args.args or {}))

    return { fired = args.name, argCount = #(args.args or {}) }
end

--- Fire a *server* net event from the client.
---
--- This exists because a server-side TriggerEvent has no `source`, so most
--- RegisterNetEvent handlers immediately fall over. Routing through the client
--- produces a genuine source, which is the only faithful way to test the path a
--- real player would take.
Methods.fire_server_event = function(args)
    if type(args.name) ~= 'string' then return nil, 'name must be a string' end

    TriggerServerEvent(args.name, table.unpack(args.args or {}))

    return { fired = args.name, argCount = #(args.args or {}) }
end

--- Read a statebag off the local player or an entity. Cheap way to assert that
--- a resource actually applied the state it claims to.
Methods.get_state = function(args)
    local bag

    if args.netId then
        local netId = tonumber(args.netId)
        if not netId then return nil, ('netId must be numeric, got: %s'):format(tostring(args.netId)) end

        local entity = NetworkGetEntityFromNetworkId(netId)
        if entity == 0 or not DoesEntityExist(entity) then
            return nil, ('no entity for netId %d'):format(netId)
        end

        bag = Entity(entity).state
    else
        bag = LocalPlayer.state
    end

    if args.key then
        return { key = args.key, value = bag[args.key] }
    end

    -- A state bag is a userdata proxy, not a table: pairs() yields nothing, so
    -- encoding it produces `[]` no matter how many keys are set. That reads as
    -- "this entity has no state", which is wrong and unfalsifiable from here.
    -- Say it is not enumerable instead, and point at the call that does work.
    return {
        value = bag,
        note = 'state bags cannot be enumerated - `value` is always empty here. Pass a key to read one, which does work.',
    }
end

Methods.heal = function()
    local playerPed = ped()

    if IsEntityDead(playerPed) then
        local coords = GetEntityCoords(playerPed)
        NetworkResurrectLocalPlayer(coords.x, coords.y, coords.z, GetEntityHeading(playerPed), true, false)
    end

    SetEntityHealth(playerPed, GetEntityMaxHealth(playerPed))
    SetPedArmour(playerPed, 100)
    ClearPedBloodDamage(playerPed)

    return { health = GetEntityHealth(playerPed), armour = GetPedArmour(playerPed) }
end

-------------------------------------------------------------------------------
-- Async jobs
--
-- Every op above answers inside the dispatch deadline, which is fine for a
-- snapshot and useless for anything that plays out over time: walking a block,
-- driving across the city, waiting on a menu. These hand back a job id at once
-- and let the work continue in its own thread, so the caller polls instead of
-- holding the socket open and timing out halfway through.
-------------------------------------------------------------------------------

local jobs = {}
local jobSeq = 0
local JOB_RETENTION_MS = 600000

---@param label string
---@param fn fun(job: table): any, string?
---@return table job
local function startJob(label, fn)
    jobSeq = jobSeq + 1

    local id = ('j%d'):format(jobSeq)
    local job = { id = id, label = label, status = 'running', startedAt = GetGameTimer() }
    jobs[id] = job

    CreateThread(function()
        local ok, result, err = pcall(fn, job)

        job.finishedAt = GetGameTimer()

        if not ok then
            job.status, job.error = 'error', tostring(result)
        elseif err then
            job.status, job.error = 'error', tostring(err)
        else
            job.status, job.result = 'done', result
        end
    end)

    return job
end

--- Drop finished jobs nobody collected, so a long session does not leak.
local function sweepJobs()
    local now = GetGameTimer()

    for id, job in pairs(jobs) do
        if job.finishedAt and now - job.finishedAt > JOB_RETENTION_MS then
            jobs[id] = nil
        end
    end
end

local function jobView(job, includeResult)
    local view = {
        jobId = job.id,
        label = job.label,
        status = job.status,
        progress = job.progress,
        elapsedMs = (job.finishedAt or GetGameTimer()) - job.startedAt,
    }

    if includeResult and job.status ~= 'running' then
        view.result = job.result
        view.error = job.error
        view.output = job.output
    end

    return view
end

SDMCP.startJob = startJob
SDMCP.jobView = jobView
SDMCP.sweepJobs = sweepJobs

--- Arbitrary client Lua with no response deadline.
Methods.exec_async = function(args)
    if type(args.code) ~= 'string' then return nil, 'code must be a string' end

    sweepJobs()

    local job = startJob(args.label or 'exec_async', function(j)
        local res = SDMCP.runChunk(args.code, '@sd-mcp:client_async')
        j.output = res.output

        if not res.ok then return nil, res.error end

        return res.result
    end)

    return jobView(job, false)
end

Methods.job_poll = function(args)
    local job = jobs[tostring(args.jobId)]
    if not job then return nil, ('no such job: %s'):format(tostring(args.jobId)) end

    local view = jobView(job, true)

    if args.forget and job.status ~= 'running' then jobs[job.id] = nil end

    return view
end

Methods.job_list = function()
    local out = {}

    for _, job in pairs(jobs) do
        out[#out + 1] = jobView(job, false)
    end

    table.sort(out, function(a, b) return a.jobId < b.jobId end)

    return { jobs = out, count = #out }
end

-------------------------------------------------------------------------------
-- Waiting and movement
-------------------------------------------------------------------------------

--- Poll a chunk until it returns something truthy.
---
--- Hand-written poll loops were the single most repeated thing anyone wrote
--- against this bridge: menus open asynchronously, peds arrive when they
--- arrive, and checking once immediately after acting reads a false negative.
Methods.wait_for = function(args)
    if type(args.code) ~= 'string' then return nil, 'code must be a string' end

    local timeout = math.min(tonumber(args.timeoutMs) or 10000, 120000)
    local interval = math.max(tonumber(args.intervalMs) or 200, 50)
    local deadline = GetGameTimer() + timeout
    local startedAt = GetGameTimer()
    local polls, last = 0, nil

    while GetGameTimer() < deadline do
        polls = polls + 1

        local res = SDMCP.runChunk(args.code, '@sd-mcp:client_wait')

        if not res.ok then
            return { satisfied = false, polls = polls, error = res.error }
        end

        last = res.result

        if last ~= nil and last ~= false then
            return { satisfied = true, polls = polls, waitedMs = GetGameTimer() - startedAt, value = last }
        end

        Wait(interval)
    end

    return { satisfied = false, timedOut = true, polls = polls, waitedMs = GetGameTimer() - startedAt, lastValue = last }
end

local FOOT_SPEEDS = { walk = 1.0, run = 2.0, sprint = 3.0 }

--- Move the ped (or the car it is driving) to a point using the game's own
--- pathfinding, and report arrival. Async because a city block is 20+ seconds.
Methods.goto_coord = function(args)
    local x, y = tonumber(args.x), tonumber(args.y)
    if not x or not y then return nil, 'x and y are required' end

    local mode = args.mode or 'run'
    local drive = mode == 'drive'

    if not drive and not FOOT_SPEEDS[mode] then
        return nil, ('mode must be walk, run, sprint or drive - got %s'):format(tostring(mode))
    end

    local radius = tonumber(args.radius) or (drive and 25.0 or 2.0)
    local timeout = math.min(tonumber(args.timeoutMs) or 90000, 600000)
    -- Pathfinding needs a real z. The ped's own height is right often enough on
    -- foot, and arrival is judged on the horizontal distance anyway.
    local z = tonumber(args.z) or GetEntityCoords(ped()).z
    local target = vector3(x, y, z)

    local job = startJob(('goto:%s %.1f,%.1f'):format(mode, x, y), function(j)
        local playerPed = ped()
        local vehicle = GetVehiclePedIsIn(playerPed, false)

        if drive then
            if vehicle == 0 then return nil, 'drive mode needs the player to be in a vehicle' end
            if GetPedInVehicleSeat(vehicle, -1) ~= playerPed then return nil, 'drive mode needs the player in the driver seat' end

            SetVehicleEngineOn(vehicle, true, true, false)
            SetPedKeepTask(playerPed, true)
            SetDriverAbility(playerPed, 1.0)
            SetDriverAggressiveness(playerPed, tonumber(args.aggression) or 0.35)
            TaskVehicleDriveToCoordLongrange(playerPed, vehicle, x, y, z, tonumber(args.speed) or 20.0, 786603, radius)
        else
            TaskGoToCoordAnyMeans(playerPed, x, y, z, FOOT_SPEEDS[mode], 0, false, 786603, 0.0)
        end

        local startDistance = #(GetEntityCoords(playerPed) - target)
        local deadline = GetGameTimer() + timeout
        local stuckSince, lastRemaining = GetGameTimer(), startDistance

        j.progress = { startDistance = math.floor(startDistance), remaining = math.floor(startDistance) }

        while GetGameTimer() < deadline do
            Wait(250)

            playerPed = ped()

            local remaining = #(GetEntityCoords(playerPed) - target)
            local speedKmh = GetEntitySpeed(playerPed) * 3.6

            j.progress = {
                startDistance = math.floor(startDistance),
                remaining = math.floor(remaining),
                speedKmh = math.floor(speedKmh),
            }

            if remaining <= radius then
                ClearPedTasks(playerPed)
                return { arrived = true, remaining = math.floor(remaining), startDistance = math.floor(startDistance) }
            end

            -- A ped that has not closed a metre in 12s is wedged on geometry or
            -- was never given a reachable target. Reporting that beats burning
            -- the whole timeout and reporting a bare "did not arrive".
            if lastRemaining - remaining > 1.0 then
                stuckSince, lastRemaining = GetGameTimer(), remaining
            elseif GetGameTimer() - stuckSince > 12000 then
                ClearPedTasks(playerPed)
                return { arrived = false, stuck = true, remaining = math.floor(remaining), startDistance = math.floor(startDistance) }
            end
        end

        ClearPedTasks(ped())

        return {
            arrived = false,
            timedOut = true,
            remaining = math.floor(#(GetEntityCoords(ped()) - target)),
            startDistance = math.floor(startDistance),
        }
    end)

    return jobView(job, false)
end

-------------------------------------------------------------------------------
-- World scanning
-------------------------------------------------------------------------------

local POOLS = {
    object  = { first = FindFirstObject,  next = FindNextObject,  close = EndFindObject },
    ped     = { first = FindFirstPed,     next = FindNextPed,     close = EndFindPed },
    vehicle = { first = FindFirstVehicle, next = FindNextVehicle, close = EndFindVehicle },
}

--- Scan a world pool, optionally filtered by model.
---
--- "Find every dumpster near me" is a 25-line enumerate-and-sort chunk that got
--- rewritten by hand every time it was needed. This is that chunk, once.
Methods.find_entities = function(args)
    local kind = args.kind or 'object'
    local pool = POOLS[kind]

    if not pool then
        return nil, ('kind must be object, ped or vehicle - got %s'):format(tostring(kind))
    end

    local origin = GetEntityCoords(ped())
    if args.x and args.y then
        origin = vector3(tonumber(args.x), tonumber(args.y), tonumber(args.z) or origin.z)
    end

    local radius = tonumber(args.radius) or 100.0
    local limit = math.min(tonumber(args.limit) or 25, 200)

    local wanted
    if args.models and #args.models > 0 then
        wanted = {}
        for _, model in ipairs(args.models) do
            local hash = type(model) == 'number' and model or joaat(model)
            wanted[hash & 0xFFFFFFFF] = model
        end
    end

    local playerPed = ped()
    local found = {}
    local handle, entity = pool.first()
    local more = true

    repeat
        if DoesEntityExist(entity) and entity ~= playerPed then
            local hash = GetEntityModel(entity) & 0xFFFFFFFF
            local name = wanted and wanted[hash]

            if not wanted or name then
                local coords = GetEntityCoords(entity)
                local distance = #(origin - coords)

                if distance <= radius then
                    local networked = NetworkGetEntityIsNetworked(entity)

                    found[#found + 1] = {
                        entity = entity,
                        model = name or hash,
                        modelHash = hash,
                        distance = math.floor(distance * 10) / 10,
                        coords = coords,
                        networked = networked,
                        netId = networked and NetworkGetNetworkIdFromEntity(entity) or nil,
                        dead = kind == 'ped' and IsEntityDead(entity) or nil,
                    }
                end
            end
        end

        more, entity = pool.next(handle)
    until not more

    pool.close(handle)

    table.sort(found, function(a, b) return a.distance < b.distance end)

    local out = {}
    for i = 1, math.min(#found, limit) do out[i] = found[i] end

    return { kind = kind, totalMatched = #found, returned = #out, entities = out }
end

-------------------------------------------------------------------------------
-- Peds and combat
-------------------------------------------------------------------------------

--- Spawn a ped, optionally armed and hostile.
---
--- The point is to reproduce an ambush a resource normally rolls for, on
--- demand, instead of repeating an action twenty times waiting for a 15% chance
--- to land.
Methods.spawn_ped = function(args)
    if not args.model then return nil, 'model is required' end

    local hash = type(args.model) == 'number' and args.model or joaat(args.model)

    if not IsModelInCdimage(hash) then
        return nil, ('unknown ped model: %s'):format(tostring(args.model))
    end

    if not loadModel(hash) then
        return nil, ('timed out loading model: %s'):format(tostring(args.model))
    end

    local playerPed = ped()
    local origin = GetEntityCoords(playerPed)
    local heading = GetEntityHeading(playerPed)
    local distance = tonumber(args.distance) or 4.0
    local radians = math.rad(heading)

    local x = tonumber(args.x) or (origin.x - math.sin(radians) * distance)
    local y = tonumber(args.y) or (origin.y + math.cos(radians) * distance)
    local z = tonumber(args.z) or origin.z

    local npc = CreatePed(4, hash, x, y, z, heading + 180.0, true, true)
    SetModelAsNoLongerNeeded(hash)

    if npc == 0 then return nil, 'CreatePed returned 0' end

    SetEntityAsMissionEntity(npc, true, true)
    SetPedDropsWeaponsWhenDead(npc, args.dropWeapon ~= false)

    if args.weapon then
        GiveWeaponToPed(npc, joaat(args.weapon), 250, false, true)
    end

    if args.health then SetEntityHealth(npc, tonumber(args.health)) end
    if args.armour then SetPedArmour(npc, tonumber(args.armour)) end

    if args.hostile then
        SetPedRelationshipGroupHash(npc, joaat('HATES_PLAYER'))
        SetPedFleeAttributes(npc, 0, false)
        SetPedCombatAttributes(npc, 46, true)
        SetPedCombatMovement(npc, 3)
        SetPedAccuracy(npc, tonumber(args.accuracy) or 40)
        TaskCombatPed(npc, playerPed, 0, 16)
    end

    return {
        entity = npc,
        netId = NetworkGetNetworkIdFromEntity(npc),
        model = args.model,
        coords = GetEntityCoords(npc),
        hostile = args.hostile == true,
        armed = args.weapon or false,
    }
end

---@return number? entity, string? err
local function resolveEntity(args)
    if args.netId then
        local netId = tonumber(args.netId)
        if not netId then return nil, ('netId must be numeric, got: %s'):format(tostring(args.netId)) end

        local entity = NetworkGetEntityFromNetworkId(netId)
        if entity == 0 or not DoesEntityExist(entity) then return nil, ('no entity for netId %d'):format(netId) end

        return entity
    end

    if args.entity then
        local entity = tonumber(args.entity)
        if not entity or not DoesEntityExist(entity) then return nil, ('no such entity: %s'):format(tostring(args.entity)) end

        return entity
    end

    return nil, 'netId or entity is required'
end

SDMCP.resolveEntity = resolveEntity

--- Make the player ped fight. Async, because a fight is not instant and the
--- interesting answer is "did it end and how", not "was the task issued".
Methods.player_attack = function(args)
    local playerPed = ped()
    local targets = {}

    if args.netId or args.entity then
        local entity, err = resolveEntity(args)
        if not entity then return nil, err end

        targets[1] = entity
    else
        -- No explicit target: take every hostile-looking ped in range, which is
        -- what "fight off whatever jumped me" actually means.
        local radius = tonumber(args.radius) or 25.0
        local origin = GetEntityCoords(playerPed)
        local handle, entity = FindFirstPed()
        local more = true

        repeat
            if DoesEntityExist(entity) and entity ~= playerPed and not IsPedAPlayer(entity) and not IsEntityDead(entity) then
                if #(origin - GetEntityCoords(entity)) <= radius then
                    targets[#targets + 1] = entity
                end
            end
            more, entity = FindNextPed(handle)
        until not more

        EndFindPed(handle)
    end

    if #targets == 0 then return nil, 'no target found to attack' end

    if args.weapon then
        GiveWeaponToPed(playerPed, joaat(args.weapon), 250, false, true)
        SetCurrentPedWeapon(playerPed, joaat(args.weapon), true)
    end

    local timeout = math.min(tonumber(args.timeoutMs) or 45000, 300000)

    local job = startJob(('attack %d target(s)'):format(#targets), function(j)
        local killed, startHealth = 0, GetEntityHealth(ped())
        local deadline = GetGameTimer() + timeout

        SetPedCombatAttributes(ped(), 46, true)
        SetPedCombatAbility(ped(), 2)
        TaskCombatPed(ped(), targets[1], 0, 16)

        while GetGameTimer() < deadline do
            Wait(400)

            local alive = nil
            killed = 0

            for _, target in ipairs(targets) do
                if DoesEntityExist(target) and not IsEntityDead(target) then
                    alive = alive or target
                else
                    killed = killed + 1
                end
            end

            j.progress = { killed = killed, of = #targets, playerHealth = GetEntityHealth(ped()) }

            if not alive then
                return {
                    allDown = true,
                    killed = killed,
                    playerHealth = GetEntityHealth(ped()),
                    damageTaken = startHealth - GetEntityHealth(ped()),
                }
            end

            if IsEntityDead(ped()) then
                return { allDown = false, playerDied = true, killed = killed }
            end

            TaskCombatPed(ped(), alive, 0, 16)
        end

        return { allDown = false, timedOut = true, killed = killed, playerHealth = GetEntityHealth(ped()) }
    end)

    return jobView(job, false)
end

Methods.delete_entity = function(args)
    local entity, err = resolveEntity(args)
    if not entity then return nil, err end

    SetEntityAsMissionEntity(entity, true, true)
    DeleteEntity(entity)

    return { deleted = not DoesEntityExist(entity) }
end

-------------------------------------------------------------------------------
-- UI and callbacks
-------------------------------------------------------------------------------

--- What the interface layer is doing. Screenshots cannot see NUI at all, so
--- this is the only way to assert that a menu actually opened.
Methods.nui_state = function()
    return {
        nuiFocused = IsNuiFocused(),
        keepInput = IsNuiFocusKeepingInput(),
        cursorVisible = IsNuiFocused(),
        pauseMenu = IsPauseMenuActive(),
        hudHidden = IsHudHidden(),
        radarHidden = IsRadarHidden(),
        playerControl = IsPlayerControlOn(PlayerId()),
    }
end

--- Invoke an ox_lib server callback from the client.
---
--- sd-mcp does not depend on ox_lib on purpose - it has to keep working when
--- ox_lib is itself the broken thing - so the wire format is reimplemented here
--- rather than imported. Mirrors ox_lib/imports/callback: the client announces
--- a key, fires `__ox_cb_<event>`, and the reply lands on `__ox_cb_<resource>`.
Methods.ox_callback = function(args)
    if type(args.name) ~= 'string' then return nil, 'name must be a string' end

    local resource = GetCurrentResourceName()
    local responseEvent = ('__ox_cb_%s'):format(resource)
    local key = ('%s:%d'):format(args.name, math.random(0, 100000))
    local inbox

    RegisterNetEvent(responseEvent)
    local handler = AddEventHandler(responseEvent, function(gotKey, ...)
        if gotKey == key then inbox = { ... } end
    end)

    TriggerServerEvent('ox_lib:validateCallback', args.name, resource, key)
    TriggerServerEvent(('__ox_cb_%s'):format(args.name), resource, key, table.unpack(args.args or {}))

    local timeout = math.min(tonumber(args.timeoutMs) or 8000, 30000)
    local deadline = GetGameTimer() + timeout

    while inbox == nil and GetGameTimer() < deadline do Wait(10) end

    RemoveEventHandler(handler)

    if inbox == nil then
        return nil, ('ox_lib callback %q did not respond within %dms'):format(args.name, timeout)
    end

    return { name = args.name, response = inbox }
end

-------------------------------------------------------------------------------
-- Event spying
-------------------------------------------------------------------------------

local watches = {}
local WATCH_LIMIT = 50

--- Record every firing of named events, so "did this resource actually emit
--- what it claims" becomes an assertion instead of a guess.
Methods.watch_events = function(args)
    local names = args.names

    if type(names) ~= 'table' or #names == 0 then
        return nil, 'names must be a non-empty array of event names'
    end

    local added = {}

    for _, name in ipairs(names) do
        if not watches[name] then
            local entry = { log = {}, dropped = 0 }

            -- Registered as a net event too, so server -> client events are
            -- caught as well as local ones. This is a dev bridge; the widened
            -- surface is the point.
            RegisterNetEvent(name)
            entry.handler = AddEventHandler(name, function(...)
                if #entry.log >= WATCH_LIMIT then
                    entry.dropped = entry.dropped + 1
                    return
                end

                entry.log[#entry.log + 1] = { at = GetGameTimer(), args = SDMCP.sanitize({ ... }) }
            end)

            watches[name] = entry
            added[#added + 1] = name
        end
    end

    local watching = {}
    for name in pairs(watches) do watching[#watching + 1] = name end

    return { added = added, watching = watching }
end

Methods.watch_poll = function(args)
    local out, total = {}, 0

    for name, entry in pairs(watches) do
        if not args.name or args.name == name then
            out[name] = { count = #entry.log, dropped = entry.dropped, firings = entry.log }
            total = total + #entry.log

            if args.drain then entry.log, entry.dropped = {}, 0 end
        end
    end

    return { events = out, totalFirings = total }
end

Methods.watch_clear = function()
    local cleared = 0

    for name, entry in pairs(watches) do
        RemoveEventHandler(entry.handler)
        watches[name] = nil
        cleared = cleared + 1
    end

    return { cleared = cleared }
end

-------------------------------------------------------------------------------
-- Statebag spying
--
-- watch_events answers "did this resource emit what it claims". Modern resources
-- increasingly publish state instead of emitting events, and a statebag write is
-- invisible to an event watcher - so without this half, half the traffic on a
-- Qbox server cannot be observed at all.
-------------------------------------------------------------------------------

Methods.watch_state = function(args)
    return SDMCP.watchState(args)
end

-------------------------------------------------------------------------------
-- Spawn completion
-------------------------------------------------------------------------------

--- Clear the state that logging in without the character-select UI leaves behind.
---
--- Creating or loading a character through qbx_core's `Login` export skips the
--- UI, so nothing ever tells that UI to close: its ox_lib menu stays drawn and
--- holding NUI focus, and its preview camera stays rendering - which means every
--- screenshot shows a rooftop somewhere instead of wherever the ped actually is.
local function clearSelectionUi()
    -- pcall: ox_lib may not be started, and neither export is worth failing over.
    local menu = pcall(function() exports.ox_lib:hideMenu(false) end)
    local context = pcall(function() exports.ox_lib:hideContext(false) end)

    SetNuiFocus(false, false)
    SetNuiFocusKeepInput(false)
    DestroyAllCams(true)
    RenderScriptCams(false, false, 0, true, true)

    local ped = PlayerPedId()

    FreezeEntityPosition(ped, false)
    SetEntityVisible(ped, true, false)
    SetEntityCollision(ped, true, true)
    DisplayRadar(true)

    return menu, context
end

--- Get the bot from "logged in" to "standing in a streamed world".
---
--- This deliberately does *not* drive qbx_spawn's location picker, because that
--- picker never appears: `qb-spawn:client:setupSpawns` is fired by the
--- character-select UI, and loading a character through qbx_core's `Login`
--- export skips that UI entirely. So there is nothing waiting for input, and -
--- worse - nothing ever fades the screen back in after multichar faded it out.
---
--- Instead this replicates the picker's own confirm branch
--- (qbx_spawn/client/main.lua:218-232) directly, which for a bot is strictly
--- better: no scaleform, no synthetic input, no timing race.
---@param args { x?: number, y?: number, z?: number, heading?: number, announceLoad?: boolean }
Methods.finish_spawn = function(args)
    local ped = PlayerPedId()

    if args.x and args.y and args.z then
        local x, y, z = args.x + 0.0, args.y + 0.0, args.z + 0.0

        -- Ask for collision before the move, or the ped lands in an unstreamed
        -- cell and falls through the map while the world loads under it.
        RequestCollisionAtCoord(x, y, z)
        SetEntityCoords(ped, x, y, z, false, false, false, false)
        SetEntityHeading(ped, (args.heading or 0.0) + 0.0)
    end

    -- Every other resource keys its own setup off these - HUD, inventory, phone,
    -- target. Skipping them leaves the bot logged in but half-initialised, which
    -- looks like "the character loaded and nothing works".
    --
    -- Guarded because they must fire exactly once per session: the server only
    -- sets this when it actually performed the login.
    if args.announceLoad then
        TriggerServerEvent('QBCore:Server:OnPlayerLoaded')
        TriggerEvent('QBCore:Client:OnPlayerLoaded')
    end

    FreezeEntityPosition(ped, false)
    SetEntityVisible(ped, true, false)
    SetEntityCollision(ped, true, true)
    DisplayRadar(true)

    local menu, context = clearSelectionUi()

    -- Recover the fade multichar left behind. Harmless when already faded in.
    DoScreenFadeIn(500)

    -- Wait for collision under the ped. Until the world streams in, coordinates
    -- read back at a guessed height and every ground probe lies.
    local settled = false
    local deadline = GetGameTimer() + 10000

    while GetGameTimer() < deadline do
        if HasCollisionLoadedAroundEntity(ped) and IsScreenFadedIn() then
            settled = true
            break
        end
        Wait(100)
    end

    local coords = GetEntityCoords(ped)
    local found, groundZ = GetGroundZFor_3dCoord(coords.x, coords.y, coords.z + 1.0, false)

    return {
        announcedLoad = args.announceLoad and true or false,
        movedTo = (args.x and args.y and args.z) and true or false,
        frozen = IsEntityPositionFrozen(ped),
        nuiFocused = IsNuiFocused(),
        fadedIn = IsScreenFadedIn(),
        collisionLoaded = settled,
        hidMenu = menu,
        hidContext = context,
        interior = GetInteriorFromEntity(ped),
        groundMeasured = found and true or false,
        groundZ = found and groundZ or nil,
        coords = { x = coords.x, y = coords.y, z = coords.z },
    }
end

-------------------------------------------------------------------------------
-- Instance identity
-------------------------------------------------------------------------------

--- Report whether this client is the automation instance.
---
--- The bot is a FiveM `-cl2` second instance launched with `+set sd_mcp_bot 1`.
--- It shares the human client's Rockstar account, so every identifier the server
--- can see is identical between the two - this convar is the only thing that is
--- not, and only the client can read it.
local function announce()
    TriggerServerEvent('sd-mcp:announce', GetConvar('sd_mcp_bot', '0') == '1')
end

CreateThread(function()
    -- A server id of -1 means the connection is not far enough along for the
    -- announce to be attributable to a source yet.
    while GetPlayerServerId(PlayerId()) < 1 do Wait(200) end
    announce()
end)

RegisterNetEvent('sd-mcp:whoAreYou', announce)

-------------------------------------------------------------------------------
-- Dispatch
-------------------------------------------------------------------------------

RegisterNetEvent('sd-mcp:exec', function(jobId, op, args)
    -- CreateThread so handlers are free to Wait() - model loading and ground
    -- probing both need to yield, and a net event callback that blocks would
    -- stall the whole client.
    CreateThread(function()
        local handler = SDMCP.ops[op]

        if not handler then
            TriggerServerEvent('sd-mcp:result', jobId, false, ('unknown client op: %s'):format(tostring(op)))
            return
        end

        local ok, result, err = pcall(handler, args or {})

        if not ok then
            TriggerServerEvent('sd-mcp:result', jobId, false, tostring(result))
        elseif err then
            TriggerServerEvent('sd-mcp:result', jobId, false, tostring(err))
        else
            TriggerServerEvent('sd-mcp:result', jobId, true, SDMCP.sanitize(result))
        end
    end)
end)
