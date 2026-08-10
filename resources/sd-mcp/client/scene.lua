--- Building and stressing the world.
---
--- Three jobs that all reduce to "put entities somewhere and remember where":
--- reproducing a scene, nudging a prop until its coordinates are right for a
--- config file, and spawning enough of anything to see what it costs.

local Methods = SDMCP.ops
local ped = SDMCP.ped
local try = SDMCP.try
local round = SDMCP.round

-------------------------------------------------------------------------------
-- Scenes
-------------------------------------------------------------------------------

local scenes = {}

--- Save and restore a set of entities.
---
--- Setting up a test often means placing five props and two vehicles just so,
--- and then the resource under test deletes them, or a restart does. Recording
--- what is there and being able to put it back turns that from a chore into a
--- call.
Methods.scene = function(args)
    local action = args.action or 'save'
    local name = args.name or 'default'

    if action == 'list' then
        local out = {}

        for key, scene in pairs(scenes) do
            out[#out + 1] = { name = key, entities = #scene.entities, savedAt = scene.savedAt }
        end

        return { scenes = out, count = #out }
    end

    if action == 'delete' then
        local existed = scenes[name] ~= nil
        scenes[name] = nil

        return { name = name, deleted = existed }
    end

    if action == 'save' then
        local origin = GetEntityCoords(ped())
        local radius = tonumber(args.radius) or 50.0
        local playerPed = ped()
        local entities = {}

        local pools = {
            { kind = 'object', first = FindFirstObject, next = FindNextObject, close = EndFindObject },
            { kind = 'vehicle', first = FindFirstVehicle, next = FindNextVehicle, close = EndFindVehicle },
            { kind = 'ped', first = FindFirstPed, next = FindNextPed, close = EndFindPed },
        }

        for _, pool in ipairs(pools) do
            if not args.kinds or args.kinds[pool.kind] then
                local handle, entity = pool.first()
                local more = true

                repeat
                    if DoesEntityExist(entity) and entity ~= playerPed then
                        -- Mission entities only by default: the world is full of
                        -- ambient props and traffic nobody placed, and restoring
                        -- those would spawn a second copy of the map.
                        local wanted = args.allEntities == true or IsEntityAMissionEntity(entity)

                        if wanted then
                            local coords = GetEntityCoords(entity)

                            if #(origin - coords) <= radius then
                                entities[#entities + 1] = {
                                    kind = pool.kind,
                                    model = GetEntityModel(entity) & 0xFFFFFFFF,
                                    coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
                                    heading = round(GetEntityHeading(entity)),
                                    frozen = try(IsEntityPositionFrozen, entity) or false,
                                }
                            end
                        end
                    end

                    more, entity = pool.next(handle)
                until not more

                pool.close(handle)
            end
        end

        scenes[name] = { savedAt = GetGameTimer(), entities = entities }

        return { name = name, saved = #entities, radius = radius }
    end

    if action ~= 'restore' then
        return nil, ('unknown scene action: %s'):format(tostring(action))
    end

    local scene = scenes[name]
    if not scene then return nil, ('no scene named %q'):format(name) end

    local spawned, failed = 0, 0

    for _, record in ipairs(scene.entities) do
        local hash = record.model

        if SDMCP.loadModel(hash, 4000) then
            local entity

            if record.kind == 'vehicle' then
                entity = CreateVehicle(hash, record.coords.x, record.coords.y, record.coords.z, record.heading, true, false)
            elseif record.kind == 'ped' then
                entity = CreatePed(4, hash, record.coords.x, record.coords.y, record.coords.z, record.heading, true, true)
            else
                entity = CreateObject(hash, record.coords.x, record.coords.y, record.coords.z, true, true, false)
                SetEntityHeading(entity, record.heading)
            end

            SetModelAsNoLongerNeeded(hash)

            if entity and entity ~= 0 then
                SetEntityAsMissionEntity(entity, true, true)
                if record.frozen then FreezeEntityPosition(entity, true) end

                spawned = spawned + 1
            else
                failed = failed + 1
            end
        else
            failed = failed + 1
        end
    end

    return { name = name, spawned = spawned, failed = failed, of = #scene.entities }
end

-------------------------------------------------------------------------------
-- Prop placement
--
-- Getting a prop's coordinates right for a config file is fiddly by hand and
-- was the reason sd-itemspawner and object_gizmo exist. This is the headless
-- version: spawn, nudge, read off a pasteable literal.
-------------------------------------------------------------------------------

local placing

Methods.place = function(args)
    local action = args.action or 'start'

    if action == 'start' then
        if not args.model then return nil, 'model is required' end

        local hash = type(args.model) == 'number' and args.model or joaat(args.model)

        if not IsModelInCdimage(hash) then return nil, ('unknown model: %s'):format(tostring(args.model)) end
        if not SDMCP.loadModel(hash) then return nil, 'model never streamed in' end

        if placing and DoesEntityExist(placing.entity) then DeleteEntity(placing.entity) end

        local playerPed = ped()
        local origin = GetEntityCoords(playerPed)
        local heading = GetEntityHeading(playerPed)
        local distance = tonumber(args.distance) or 2.0
        local radians = math.rad(heading)

        local x = tonumber(args.x) or (origin.x - math.sin(radians) * distance)
        local y = tonumber(args.y) or (origin.y + math.cos(radians) * distance)
        local z = tonumber(args.z) or origin.z

        local entity = CreateObject(hash, x, y, z, false, true, false)
        SetModelAsNoLongerNeeded(hash)

        if entity == 0 then return nil, 'CreateObject returned 0' end

        SetEntityAsMissionEntity(entity, true, true)
        FreezeEntityPosition(entity, true)
        SetEntityCollision(entity, false, false)

        if args.snapToGround ~= false then PlaceObjectOnGroundProperly(entity) end

        placing = { entity = entity, model = args.model, hash = hash }

        local coords = GetEntityCoords(entity)

        return {
            entity = entity,
            model = args.model,
            coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
            heading = round(GetEntityHeading(entity)),
        }
    end

    if not placing or not DoesEntityExist(placing.entity) then
        return nil, 'nothing is being placed - call action start first'
    end

    local entity = placing.entity

    if action == 'move' then
        local coords = GetEntityCoords(entity)

        -- Deltas rather than absolutes, because placement is iterative: "a bit
        -- left, a bit up" is how anyone actually does this.
        local x = coords.x + (tonumber(args.dx) or 0.0)
        local y = coords.y + (tonumber(args.dy) or 0.0)
        local z = coords.z + (tonumber(args.dz) or 0.0)

        if args.x then x = tonumber(args.x) end
        if args.y then y = tonumber(args.y) end
        if args.z then z = tonumber(args.z) end

        SetEntityCoords(entity, x, y, z, false, false, false, false)

        if args.heading then SetEntityHeading(entity, tonumber(args.heading) + 0.0) end
        if args.dh then SetEntityHeading(entity, GetEntityHeading(entity) + tonumber(args.dh)) end
        if args.rotate then
            SetEntityRotation(entity, tonumber(args.rx) or 0.0, tonumber(args.ry) or 0.0, tonumber(args.rz) or GetEntityHeading(entity), 2, true)
        end
        if args.snapToGround then PlaceObjectOnGroundProperly(entity) end
    elseif action == 'to_aim' then
        -- Put it where the camera is looking, which beats nudging when the
        -- target is more than a metre away.
        local camera = GetGameplayCamCoord()
        local rot = GetGameplayCamRot(2)
        local pitch, yaw = math.rad(rot.x), math.rad(rot.z)
        local horizontal = math.abs(math.cos(pitch))
        local direction = vector3(-math.sin(yaw) * horizontal, math.cos(yaw) * horizontal, math.sin(pitch))
        local destination = camera + (direction * (tonumber(args.distance) or 15.0))

        local handle = StartShapeTestLosProbe(camera.x, camera.y, camera.z, destination.x, destination.y, destination.z, -1, ped(), 4)
        local status, hit, endCoords

        repeat
            Wait(0)
            status, hit, endCoords = GetShapeTestResult(handle)
        until status ~= 1

        if hit == 1 or hit == true then
            SetEntityCoords(entity, endCoords.x, endCoords.y, endCoords.z, false, false, false, false)
            PlaceObjectOnGroundProperly(entity)
        else
            return nil, 'the ray hit nothing - look at a surface'
        end
    elseif action == 'finish' then
        local coords = GetEntityCoords(entity)
        local heading = GetEntityHeading(entity)

        if args.keep == false then DeleteEntity(entity) end

        placing = nil

        return {
            model = args.model or placing and placing.model,
            coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
            heading = round(heading),
            -- The whole point: something that can be pasted into a config
            -- without retyping four numbers.
            vector3 = ('vector3(%.2f, %.2f, %.2f)'):format(coords.x, coords.y, coords.z),
            vector4 = ('vector4(%.2f, %.2f, %.2f, %.2f)'):format(coords.x, coords.y, coords.z, heading),
            kept = args.keep ~= false,
        }
    elseif action ~= 'get' then
        return nil, ('unknown place action: %s'):format(tostring(action))
    end

    local coords = GetEntityCoords(entity)
    local heading = GetEntityHeading(entity)

    return {
        entity = entity,
        model = placing.model,
        coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
        heading = round(heading),
        vector4 = ('vector4(%.2f, %.2f, %.2f, %.2f)'):format(coords.x, coords.y, coords.z, heading),
    }
end

-------------------------------------------------------------------------------
-- Stress
-------------------------------------------------------------------------------

--- Spawn a lot of something and measure what it costs.
---
--- Answers "will this fall over at scale" before a live server answers it for
--- you. Cleans up after itself by default, because the alternative is a hundred
--- abandoned vehicles nobody can find.
Methods.stress = function(args)
    local kind = args.kind or 'vehicle'
    local count = math.min(math.floor(tonumber(args.count) or 20), 150)
    local model = args.model or (kind == 'vehicle' and 'blista' or kind == 'ped' and 'a_m_m_tramp_01' or 'prop_barrel_01a')
    local hash = joaat(model)

    if not IsModelInCdimage(hash) then return nil, ('unknown model: %s'):format(model) end
    if not SDMCP.loadModel(hash) then return nil, ('%s never streamed in'):format(model) end

    local function sampleFps()
        local total = 0.0

        for _ = 1, 20 do
            total = total + GetFrameTime()
            Wait(0)
        end

        return round(1.0 / math.max(total / 20, 0.0001), 1)
    end

    local before = sampleFps()
    local origin = GetEntityCoords(ped())
    local radius = tonumber(args.radius) or 25.0
    local spawned = {}

    for index = 1, count do
        local angle = (index / count) * math.pi * 2
        local ring = radius * (0.4 + (index % 5) / 5)
        local x, y = origin.x + math.cos(angle) * ring, origin.y + math.sin(angle) * ring
        local entity

        if kind == 'vehicle' then
            entity = CreateVehicle(hash, x, y, origin.z, angle * 57.3, true, false)
        elseif kind == 'ped' then
            entity = CreatePed(4, hash, x, y, origin.z, angle * 57.3, true, true)
        else
            entity = CreateObject(hash, x, y, origin.z, true, true, false)
        end

        if entity and entity ~= 0 then
            SetEntityAsMissionEntity(entity, true, true)
            spawned[#spawned + 1] = entity
        end

        if index % 10 == 0 then Wait(0) end
    end

    SetModelAsNoLongerNeeded(hash)

    Wait(math.floor(tonumber(args.settleMs) or 2000))

    local during = sampleFps()

    local removed = 0

    if args.cleanup ~= false then
        for _, entity in ipairs(spawned) do
            if DoesEntityExist(entity) then
                DeleteEntity(entity)
                removed = removed + 1
            end
        end

        Wait(500)
    end

    return {
        kind = kind,
        model = model,
        requested = count,
        spawned = #spawned,
        fps = { before = before, withEntities = during, after = args.cleanup ~= false and sampleFps() or nil },
        costPerEntityMs = #spawned > 0 and round(((1000 / math.max(during, 1)) - (1000 / math.max(before, 1))) / #spawned, 3) or nil,
        cleanedUp = removed,
    }
end
