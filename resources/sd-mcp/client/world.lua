--- Environment, camera, debug drawing and world queries.
---
--- Split out of client/main.lua because that file is the transport and the core
--- ops; everything here is "look at, measure or restyle the world" and grows
--- independently of it.

local Methods = SDMCP.ops
local ped = SDMCP.ped
local try = SDMCP.try
local round = SDMCP.round

-------------------------------------------------------------------------------
-- Environment
-------------------------------------------------------------------------------

--- The only weather names the engine accepts. Validated rather than passed
--- straight through, because a typo silently does nothing and then you spend ten
--- minutes wondering why the rain never started.
local WEATHER_TYPES = {
    'EXTRASUNNY', 'CLEAR', 'NEUTRAL', 'SMOG', 'FOGGY', 'OVERCAST', 'CLOUDS',
    'CLEARING', 'RAIN', 'THUNDER', 'SNOW', 'BLIZZARD', 'SNOWLIGHT', 'XMAS', 'HALLOWEEN',
}

local VALID_WEATHER = {}
for _, name in ipairs(WEATHER_TYPES) do VALID_WEATHER[name] = true end

local function environment()
    local coords = GetEntityCoords(ped())

    return {
        clock = {
            hour = GetClockHours(),
            minute = GetClockMinutes(),
            second = GetClockSeconds(),
            formatted = ('%02d:%02d'):format(GetClockHours(), GetClockMinutes()),
            day = GetClockDayOfMonth(),
            month = GetClockMonth(),
            year = GetClockYear(),
        },
        weather = {
            current = try(GetPrevWeatherTypeHashName),
            next = try(GetNextWeatherTypeHashName),
            rainLevel = round(try(GetRainLevel), 2),
            snowLevel = round(try(GetSnowLevel), 2),
        },
        wind = {
            speed = round(GetWindSpeed(), 2),
            direction = round(try(GetWindDirection) and GetWindDirection().x or nil, 2),
        },
        blackout = try(GetArtificialLightsState),
        position = {
            zone = GetLabelText(GetNameOfZone(coords.x, coords.y, coords.z)),
            interior = GetInteriorFromEntity(ped()),
        },
        weatherTypes = WEATHER_TYPES,
    }
end

--- Probe the ground height at a point, waiting for the cell to stream in.
---
--- GetGroundZFor_3dCoord answers instantly and wrongly for anything not already
--- loaded, which is how config files end up full of coordinates a metre under
--- the pavement. Requesting collision and retrying is the difference between a
--- guess and a measurement.
---@param x number
---@param y number
---@param timeoutMs? number
---@return table
local function probeGround(x, y, timeoutMs)
    local deadline = GetGameTimer() + (timeoutMs or 6000)
    local probeFrom = 1000.0
    local attempts = 0

    while GetGameTimer() < deadline do
        attempts = attempts + 1

        RequestCollisionAtCoord(x + 0.0, y + 0.0, probeFrom)

        local found, groundZ = GetGroundZFor_3dCoord(x + 0.0, y + 0.0, probeFrom, false)

        if found then
            return { found = true, x = round(x), y = round(y), z = round(groundZ), attempts = attempts }
        end

        -- Sweep downwards: a single probe from 1000m misses interiors and
        -- anything under a tunnel roof.
        probeFrom = probeFrom - 25.0
        if probeFrom < -100.0 then probeFrom = 1000.0 end

        Wait(50)
    end

    return { found = false, x = round(x), y = round(y), attempts = attempts, hint = 'the cell is probably not streamed in - teleport nearby first' }
end

--- Environment control: time, weather, wind, blackout, waypoints, ground probes.
Methods.world = function(args)
    local action = args.action or 'get'

    if action == 'get' then
        return environment()
    end

    if action == 'time' then
        local hour = tonumber(args.hour)
        local minute = tonumber(args.minute) or 0
        local second = tonumber(args.second) or 0

        if hour then
            if hour < 0 or hour > 23 then return nil, 'hour must be 0-23' end
            NetworkOverrideClockTime(math.floor(hour), math.floor(minute), math.floor(second))
        end

        if args.freeze ~= nil then PauseClock(args.freeze and true or false) end

        return { clock = environment().clock, frozen = args.freeze }
    end

    if action == 'weather' then
        local weather = args.weather and tostring(args.weather):upper() or nil
        if not weather then return nil, 'weather is required, e.g. "THUNDER"' end

        if not VALID_WEATHER[weather] then
            return nil, ('unknown weather %q - valid: %s'):format(weather, table.concat(WEATHER_TYPES, ', '))
        end

        -- Clearing first, otherwise a previously persisted type wins and the new
        -- one appears to be ignored.
        ClearOverrideWeather()
        ClearWeatherTypePersist()

        if args.transitionMs and tonumber(args.transitionMs) > 0 then
            SetWeatherTypeOverTime(weather, tonumber(args.transitionMs) / 1000.0)
        else
            SetWeatherTypePersist(weather)
            SetWeatherTypeNow(weather)
            SetWeatherTypeNowPersist(weather)
        end

        if args.rain then SetRainLevel(tonumber(args.rain) + 0.0) end

        return {
            weather = weather,
            note = 'a weather sync resource (Renewed-Weathersync, qbx_weathersync) will overwrite this within seconds - stop it first, or use sync mode',
        }
    end

    if action == 'blackout' then
        local enabled = args.enabled ~= false

        SetArtificialLightsState(enabled)
        SetArtificialLightsStateAffectsVehicles(args.affectsVehicles == true)

        return { blackout = enabled }
    end

    if action == 'wind' then
        local speed = tonumber(args.speed)

        if speed then
            SetWind(speed)
            SetWindSpeed(speed)
        end

        if args.direction then SetWindDirection(tonumber(args.direction) + 0.0) end

        return { speed = round(GetWindSpeed(), 2) }
    end

    if action == 'waypoint' then
        if args.x and args.y then
            SetNewWaypoint(tonumber(args.x) + 0.0, tonumber(args.y) + 0.0)

            return { set = true, x = tonumber(args.x), y = tonumber(args.y) }
        end

        if not IsWaypointActive() then return { active = false } end

        local blip = GetFirstBlipInfoId(8)
        local coords = GetBlipInfoIdCoord(blip)

        return { active = true, coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) } }
    end

    if action == 'ground' then
        local x, y = tonumber(args.x), tonumber(args.y)
        if not x or not y then return nil, 'x and y are required' end

        return probeGround(x, y, tonumber(args.timeoutMs))
    end

    if action == 'stream' then
        local coords = GetEntityCoords(ped())
        local x = tonumber(args.x) or coords.x
        local y = tonumber(args.y) or coords.y
        local z = tonumber(args.z) or coords.z
        local deadline = GetGameTimer() + math.min(tonumber(args.timeoutMs) or 10000, 60000)

        RequestCollisionAtCoord(x, y, z)
        try(NewLoadSceneStart, x, y, z, x, y, z, 50.0, 0)

        while GetGameTimer() < deadline do
            RequestCollisionAtCoord(x, y, z)

            if HasCollisionLoadedAroundEntity(ped()) and (try(IsNewLoadSceneActive) ~= true) then
                try(NewLoadSceneStop)

                return { loaded = true, requests = try(GetNumberOfStreamingRequests) }
            end

            Wait(100)
        end

        try(NewLoadSceneStop)

        return { loaded = false, timedOut = true }
    end

    return nil, ('unknown world action: %s'):format(tostring(action))
end

-------------------------------------------------------------------------------
-- Camera
--
-- A scripted camera is the only way to photograph something the player is not
-- looking at. It matters more here than in a normal script because screenshots
-- are how anything visual gets confirmed, and walking the ped into position to
-- see a prop is slow and often impossible (roofs, interiors, water).
-------------------------------------------------------------------------------

local cam

local function destroyCam()
    if cam and DoesCamExist(cam) then
        RenderScriptCams(false, false, 0, true, true)
        DestroyCam(cam, true)
    end

    cam = nil
end

local function ensureCam()
    if cam and DoesCamExist(cam) then return cam end

    cam = CreateCam('DEFAULT_SCRIPTED_CAMERA', true)

    return cam
end

Methods.camera = function(args)
    local action = args.action or 'get'

    if action == 'get' then
        local coords = GetGameplayCamCoord()
        local rot = GetGameplayCamRot(2)

        return {
            scripted = cam ~= nil and DoesCamExist(cam),
            gameplayCam = {
                coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
                rotation = { x = round(rot.x), y = round(rot.y), z = round(rot.z) },
                fov = round(GetGameplayCamFov()),
            },
        }
    end

    if action == 'clear' then
        destroyCam()

        return { cleared = true }
    end

    -- Everything below points a scripted camera somewhere and renders through it.
    local handle = ensureCam()
    local lookAt

    if args.netId or args.entity then
        local entity, err = SDMCP.resolveEntity(args)
        if not entity then return nil, err end

        lookAt = GetEntityCoords(entity)
    elseif args.atX and args.atY then
        lookAt = vector3(tonumber(args.atX) + 0.0, tonumber(args.atY) + 0.0, tonumber(args.atZ) or GetEntityCoords(ped()).z)
    end

    if action == 'orbit' then
        -- Position on a sphere around the subject. Heading and pitch in degrees
        -- so a caller can say "look at it from the south east, slightly above"
        -- without doing trigonometry.
        local subject = lookAt or GetEntityCoords(ped())
        local radius = tonumber(args.radius) or 5.0
        local heading = math.rad(tonumber(args.heading) or 0.0)
        local pitch = math.rad(tonumber(args.pitch) or 20.0)

        local horizontal = radius * math.cos(pitch)
        local position = vector3(
            subject.x + math.sin(heading) * horizontal,
            subject.y - math.cos(heading) * horizontal,
            subject.z + radius * math.sin(pitch)
        )

        SetCamCoord(handle, position.x, position.y, position.z)
        PointCamAtCoord(handle, subject.x, subject.y, subject.z)
        lookAt = subject
    elseif action == 'set' then
        local x, y, z = tonumber(args.x), tonumber(args.y), tonumber(args.z)
        if not x or not y or not z then return nil, 'x, y and z are required for camera set' end

        -- Lua 5.4 keeps JSON integers as integers, and these camera natives want
        -- floats: `rx = -15` arrives as an integer, SetCamRot corrupts the camera,
        -- and GetCamCoord then answers NaN. Coerce everything to float first.
        SetCamCoord(handle, x + 0.0, y + 0.0, z + 0.0)

        if lookAt then
            PointCamAtCoord(handle, lookAt.x + 0.0, lookAt.y + 0.0, lookAt.z + 0.0)
        elseif args.rx or args.rz then
            StopCamPointing(handle)
            SetCamRot(
                handle,
                (tonumber(args.rx) or 0) + 0.0,
                (tonumber(args.ry) or 0) + 0.0,
                (tonumber(args.rz) or 0) + 0.0,
                2
            )
        end
    else
        return nil, ('unknown camera action: %s'):format(tostring(action))
    end

    SetCamFov(handle, (tonumber(args.fov) or 50) + 0.0)
    SetCamActive(handle, true)
    RenderScriptCams(true, args.smooth == true, tonumber(args.transitionMs) or 0, true, true)

    -- The render target needs a beat before a screenshot taken right after this
    -- shows the new view rather than the old one.
    Wait(tonumber(args.settleMs) or 350)

    local position = GetCamCoord(handle)

    return {
        active = true,
        coords = { x = round(position.x), y = round(position.y), z = round(position.z) },
        lookAt = lookAt and { x = round(lookAt.x), y = round(lookAt.y), z = round(lookAt.z) } or nil,
        note = 'screenshot now, then camera clear to hand control back',
    }
end

-------------------------------------------------------------------------------
-- Debug drawing
--
-- Coordinates in a config file are unverifiable by reading them. Drawing them in
-- the world turns "is this door position right" into a screenshot.
-------------------------------------------------------------------------------

local markers = {}
local markerSeq = 0
local markerThread = false

local function startMarkerThread()
    if markerThread then return end

    markerThread = true

    CreateThread(function()
        while next(markers) do
            local origin = GetEntityCoords(ped())

            for _, marker in pairs(markers) do
                local distance = #(origin - marker.coords)

                if distance < marker.drawDistance then
                    DrawMarker(
                        marker.markerType, marker.coords.x, marker.coords.y, marker.coords.z,
                        0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
                        marker.scale, marker.scale, marker.scale,
                        marker.r, marker.g, marker.b, marker.a,
                        false, false, 2, marker.rotate, nil, nil, false
                    )

                    if marker.label and distance < 25.0 then
                        SetDrawOrigin(marker.coords.x, marker.coords.y, marker.coords.z + marker.scale, 0)
                        SetTextScale(0.35, 0.35)
                        SetTextFont(4)
                        SetTextCentre(true)
                        SetTextColour(255, 255, 255, 215)
                        SetTextOutline()
                        BeginTextCommandDisplayText('STRING')
                        AddTextComponentSubstringPlayerName(marker.label)
                        EndTextCommandDisplayText(0.0, 0.0)
                        ClearDrawOrigin()
                    end
                end
            end

            Wait(0)
        end

        markerThread = false
    end)
end

Methods.marker = function(args)
    local action = args.action or 'add'

    if action == 'clear' then
        local cleared = 0

        for id, marker in pairs(markers) do
            if not args.id or args.id == id then
                if marker.blip and DoesBlipExist(marker.blip) then RemoveBlip(marker.blip) end

                markers[id] = nil
                cleared = cleared + 1
            end
        end

        return { cleared = cleared, remaining = SDMCP.count(markers) }
    end

    if action == 'list' then
        local out = {}

        for id, marker in pairs(markers) do
            out[#out + 1] = {
                id = id,
                label = marker.label,
                coords = { x = round(marker.coords.x), y = round(marker.coords.y), z = round(marker.coords.z) },
                distance = round(#(GetEntityCoords(ped()) - marker.coords), 1),
            }
        end

        table.sort(out, function(a, b) return a.distance < b.distance end)

        return { markers = out, count = #out }
    end

    if action ~= 'add' then
        return nil, ('unknown marker action: %s'):format(tostring(action))
    end

    -- A single call can place a whole config's worth of points, which is the
    -- normal case: "show me every stash location in this file".
    local points = args.points

    if not points and args.x and args.y then
        points = { { x = args.x, y = args.y, z = args.z, label = args.label } }
    end

    if type(points) ~= 'table' or #points == 0 then
        return nil, 'points must be a non-empty array of {x, y, z, label}, or pass x/y/z directly'
    end

    local colour = args.colour or {}
    local added = {}

    for _, point in ipairs(points) do
        local x, y = tonumber(point.x), tonumber(point.y)

        if x and y then
            -- Honour a caller-supplied id so `marker clear { id = ... }` can name the
            -- marker it created; only burn a sequence number when auto-naming. A single
            -- args.id spread over several points would collide, so only the first point
            -- takes it verbatim and the rest are suffixed.
            local id = point.id or (#points == 1 and args.id or nil)

            if id then
                id = tostring(id)
            elseif args.id then
                id = ('%s_%d'):format(args.id, #added + 1)
            else
                markerSeq = markerSeq + 1
                id = ('m%d'):format(markerSeq)
            end

            -- Reusing an id replaces the old marker; drop its blip or it leaks on the map.
            local previous = markers[id]

            if previous and previous.blip and DoesBlipExist(previous.blip) then
                RemoveBlip(previous.blip)
            end

            local z = tonumber(point.z)

            if not z then
                local ground = probeGround(x, y, 2000)
                z = ground.found and ground.z or GetEntityCoords(ped()).z
            end

            local marker = {
                id = id,
                label = point.label or args.label,
                coords = vector3(x + 0.0, y + 0.0, z + 0.0),
                markerType = tonumber(args.markerType) or 1,
                scale = tonumber(args.scale) or 1.0,
                drawDistance = tonumber(args.drawDistance) or 150.0,
                rotate = args.rotate ~= false,
                r = tonumber(colour.r) or 255,
                g = tonumber(colour.g) or 60,
                b = tonumber(colour.b) or 60,
                a = tonumber(colour.a) or 140,
            }

            if args.blip ~= false then
                marker.blip = AddBlipForCoord(marker.coords.x, marker.coords.y, marker.coords.z)
                SetBlipSprite(marker.blip, tonumber(args.blipSprite) or 1)
                SetBlipColour(marker.blip, tonumber(args.blipColour) or 1)
                SetBlipScale(marker.blip, 0.8)
                SetBlipAsShortRange(marker.blip, true)
                BeginTextCommandSetBlipName('STRING')
                AddTextComponentSubstringPlayerName(marker.label or ('sd-mcp %s'):format(id))
                EndTextCommandSetBlipName(marker.blip)
            end

            markers[id] = marker
            added[#added + 1] = { id = id, label = marker.label, z = round(z) }
        end
    end

    startMarkerThread()

    return { added = added, count = #added, total = SDMCP.count(markers) }
end

-------------------------------------------------------------------------------
-- Queries
-------------------------------------------------------------------------------

--- Cast a ray and report what it hits.
---
--- This is how you answer "what am I looking at" - which prop, which model,
--- which surface - without guessing model names from a screenshot.
Methods.raycast = function(args)
    local origin, destination

    local distance = tonumber(args.distance) or 25.0
    local playerPed = ped()

    if args.fromX and args.fromY and args.toX and args.toY then
        origin = vector3(tonumber(args.fromX) + 0.0, tonumber(args.fromY) + 0.0, tonumber(args.fromZ) + 0.0)
        destination = vector3(tonumber(args.toX) + 0.0, tonumber(args.toY) + 0.0, tonumber(args.toZ) + 0.0)
    elseif args.from == 'ped' then
        origin = GetEntityCoords(playerPed) + vector3(0.0, 0.0, 0.6)
        destination = origin + (GetEntityForwardVector(playerPed) * distance)
    else
        -- Default: down the camera, i.e. whatever is under the crosshair.
        origin = GetGameplayCamCoord()

        local rot = GetGameplayCamRot(2)
        local pitch, yaw = math.rad(rot.x), math.rad(rot.z)
        local horizontal = math.abs(math.cos(pitch))
        local direction = vector3(-math.sin(yaw) * horizontal, math.cos(yaw) * horizontal, math.sin(pitch))

        destination = origin + (direction * distance)
    end

    local handle = StartShapeTestLosProbe(
        origin.x, origin.y, origin.z,
        destination.x, destination.y, destination.z,
        tonumber(args.flags) or -1,
        playerPed,
        4
    )

    local status, hit, endCoords, normal, material, entity

    repeat
        Wait(0)
        status, hit, endCoords, normal, material, entity = GetShapeTestResultIncludingMaterial(handle)
    until status ~= 1

    local result = {
        hit = hit == 1 or hit == true,
        coords = endCoords and { x = round(endCoords.x), y = round(endCoords.y), z = round(endCoords.z) } or nil,
        normal = normal and { x = round(normal.x), y = round(normal.y), z = round(normal.z) } or nil,
        material = material,
        distance = endCoords and round(#(origin - endCoords), 2) or nil,
    }

    if entity and entity ~= 0 and DoesEntityExist(entity) then
        local kind = GetEntityType(entity)
        local networked = NetworkGetEntityIsNetworked(entity)

        result.entity = {
            handle = entity,
            type = ({ [1] = 'ped', [2] = 'vehicle', [3] = 'object' })[kind] or 'unknown',
            model = GetEntityModel(entity) & 0xFFFFFFFF,
            netId = networked and NetworkGetNetworkIdFromEntity(entity) or nil,
            health = GetEntityHealth(entity),
            coords = (function()
                local c = GetEntityCoords(entity)
                return { x = round(c.x), y = round(c.y), z = round(c.z) }
            end)(),
        }
    end

    return result
end

--- Everything worth knowing about one entity, whatever kind it is.
Methods.entity_info = function(args)
    local entity, err = SDMCP.resolveEntity(args)
    if not entity then return nil, err end

    local coords = GetEntityCoords(entity)
    local kind = GetEntityType(entity)
    local networked = NetworkGetEntityIsNetworked(entity)

    local info = {
        handle = entity,
        type = ({ [1] = 'ped', [2] = 'vehicle', [3] = 'object' })[kind] or 'unknown',
        model = GetEntityModel(entity) & 0xFFFFFFFF,
        coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
        heading = round(GetEntityHeading(entity)),
        health = GetEntityHealth(entity),
        maxHealth = GetEntityMaxHealth(entity),
        dead = IsEntityDead(entity),
        visible = IsEntityVisible(entity),
        frozen = try(IsEntityPositionFrozen, entity),
        missionEntity = IsEntityAMissionEntity(entity),
        networked = networked,
        netId = networked and NetworkGetNetworkIdFromEntity(entity) or nil,
        owner = networked and try(NetworkGetEntityOwner, entity) or nil,
        distance = round(#(GetEntityCoords(ped()) - coords), 1),
        attachedTo = try(GetEntityAttachedTo, entity),
        state = networked and SDMCP.sanitize(Entity(entity).state) or nil,
    }

    if kind == 1 then
        info.ped = {
            isPlayer = IsPedAPlayer(entity),
            armour = GetPedArmour(entity),
            weapon = GetSelectedPedWeapon(entity),
            inVehicle = IsPedInAnyVehicle(entity, false),
            ragdoll = IsPedRagdoll(entity),
            relationshipGroup = try(GetPedRelationshipGroupHash, entity),
        }
    elseif kind == 2 then
        info.vehicle = {
            plate = GetVehicleNumberPlateText(entity),
            engineHealth = round(GetVehicleEngineHealth(entity)),
            bodyHealth = round(GetVehicleBodyHealth(entity)),
            fuel = round(try(GetVehicleFuelLevel, entity), 1),
            locked = GetVehicleDoorLockStatus(entity),
            driver = try(GetPedInVehicleSeat, entity, -1),
            speedKmh = round(GetEntitySpeed(entity) * 3.6, 1),
        }
    end

    return info
end

--- Check whether models exist on this build, and optionally that they stream.
---
--- A config full of prop names is unverifiable by inspection; half of them are
--- typos or DLC-only. This turns the whole list into a pass/fail table in one
--- call instead of one crashed spawn attempt at a time.
Methods.model_check = function(args)
    local models = args.models

    if type(models) ~= 'table' or #models == 0 then
        return nil, 'models must be a non-empty array of model names'
    end

    local out = {}
    local okCount = 0

    for _, name in ipairs(models) do
        local hash = type(name) == 'number' and name or joaat(name)
        local inCdimage = IsModelInCdimage(hash)

        local entry = {
            model = name,
            hash = hash & 0xFFFFFFFF,
            valid = IsModelValid(hash),
            inCdimage = inCdimage,
            isVehicle = inCdimage and IsModelAVehicle(hash) or false,
            isPed = inCdimage and (try(IsModelAPed, hash) or false) or false,
        }

        -- Loading proves streamability, which is the thing that actually fails
        -- in practice. Off by default because it costs a second per model.
        if args.load and inCdimage then
            entry.streamable = SDMCP.loadModel(hash, tonumber(args.loadTimeoutMs) or 5000)
            SetModelAsNoLongerNeeded(hash)
        end

        if entry.inCdimage then okCount = okCount + 1 end

        out[#out + 1] = entry
    end

    return { checked = #out, usable = okCount, missing = #out - okCount, models = out }
end

-------------------------------------------------------------------------------
-- Client storage and performance
-------------------------------------------------------------------------------

--- Read and write resource KVP, including other resources' KVP.
---
--- Resources persist settings here - phone themes, UI positions, tutorial flags
--- - and those settings are otherwise completely invisible from outside the
--- game. Reading another resource's keys is possible; enumerating them is not,
--- because StartFindKvp is scoped to the calling resource.
Methods.kvp = function(args)
    local action = args.action or 'get'
    local key = args.key

    if action == 'list' then
        local prefix = args.prefix or ''
        local handle = StartFindKvp(prefix)

        if not handle or handle == -1 then return { keys = {}, note = 'no keys under this prefix for sd-mcp itself' } end

        local keys = {}

        repeat
            local found = FindKvp(handle)
            if found then keys[#keys + 1] = found end
        until not found or #keys >= 200

        EndFindKvp(handle)

        return { keys = keys, count = #keys, note = 'only sd-mcp\'s own keys are enumerable' }
    end

    if type(key) ~= 'string' then return nil, 'key must be a string' end

    if action == 'get' then
        local resource = args.resource

        if resource and resource ~= GetCurrentResourceName() then
            return {
                key = key,
                resource = resource,
                string = try(GetExternalKvpString, resource, key),
                int = try(GetExternalKvpInt, resource, key),
                float = try(GetExternalKvpFloat, resource, key),
            }
        end

        -- A stored key has exactly one type, so the two getters that do not match it
        -- throw "bad cast" rather than returning nil. Probe all three through `try`
        -- and let the caller read whichever one came back.
        return {
            key = key,
            string = try(GetResourceKvpString, key),
            int = try(GetResourceKvpInt, key),
            float = try(GetResourceKvpFloat, key),
        }
    end

    if action == 'set' then
        local kind = args.type or 'string'

        if kind == 'int' then
            SetResourceKvpInt(key, math.floor(tonumber(args.value) or 0))
        elseif kind == 'float' then
            SetResourceKvpFloat(key, (tonumber(args.value) or 0) + 0.0)
        else
            -- SET_RESOURCE_KVP is the string setter; there is no SetResourceKvpString,
            -- and the misspelling only surfaced when this branch actually ran.
            SetResourceKvp(key, tostring(args.value))
        end

        return { key = key, set = true, type = kind, note = 'writes land in sd-mcp\'s own namespace, not the target resource\'s' }
    end

    if action == 'delete' then
        DeleteResourceKvp(key)

        return { key = key, deleted = true }
    end

    return nil, ('unknown kvp action: %s'):format(tostring(action))
end

--- Client-side performance snapshot: frame time, entity counts, streaming load.
Methods.perf = function()
    -- Sample over several frames; a single GetFrameTime reading swings wildly
    -- and would make every "is this change expensive" question unanswerable.
    local samples, total, worst = 0, 0.0, 0.0

    for _ = 1, 30 do
        local frame = GetFrameTime()

        total = total + frame
        worst = math.max(worst, frame)
        samples = samples + 1

        Wait(0)
    end

    local average = total / samples

    local function poolCount(first, nextFn, close)
        local count = 0
        local handle, entity = first()
        local more = true

        repeat
            if DoesEntityExist(entity) then count = count + 1 end
            more, entity = nextFn(handle)
        until not more

        close(handle)

        return count
    end

    return {
        fps = round(1.0 / math.max(average, 0.0001), 1),
        frameTimeMs = round(average * 1000, 2),
        worstFrameMs = round(worst * 1000, 2),
        entities = {
            peds = poolCount(FindFirstPed, FindNextPed, EndFindPed),
            vehicles = poolCount(FindFirstVehicle, FindNextVehicle, EndFindVehicle),
            objects = poolCount(FindFirstObject, FindNextObject, EndFindObject),
        },
        streamingRequests = try(GetNumberOfStreamingRequests),
        players = #GetActivePlayers(),
        networkTime = try(GetNetworkTime),
    }
end
