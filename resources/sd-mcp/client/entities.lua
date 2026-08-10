--- Vehicles, peds, weapons and interaction.
---
--- These are the three things a roleplay resource actually manipulates, so they
--- are the three things a test has to be able to set up and then assert on.
--- Each op is one verb with an `action`, because a tool per vehicle property
--- would be forty tools nobody can hold in their head.

local Methods = SDMCP.ops
local ped = SDMCP.ped
local try = SDMCP.try
local round = SDMCP.round

-------------------------------------------------------------------------------
-- Vehicles
-------------------------------------------------------------------------------

--- Named mod slots. Callers pass "engine" rather than 11, because 11 is the
--- kind of number that gets transposed and then silently tunes the brakes.
local MOD_TYPES = {
    spoiler = 0, frontBumper = 1, rearBumper = 2, sideSkirt = 3, exhaust = 4,
    rollCage = 5, grille = 6, hood = 7, fender = 8, rightFender = 9, roof = 10,
    engine = 11, brakes = 12, transmission = 13, horn = 14, suspension = 15,
    armour = 16, turbo = 18, xenon = 22, frontWheels = 23, backWheels = 24,
    plateHolder = 25, trimDesign = 27, ornaments = 28, dashboard = 29,
    dialDesign = 30, doorSpeakers = 31, seats = 32, steeringWheel = 33,
    shifterLeavers = 34, plaques = 35, speakers = 36, trunk = 37, hydraulics = 38,
    engineBlock = 39, airFilter = 40, struts = 41, archCover = 42, aerials = 43,
    trim = 44, tank = 45, windows = 46, livery = 48,
}

--- Performance mods only - "make this thing fast" without touching cosmetics.
local PERFORMANCE_MODS = { 11, 12, 13, 15, 16 }

local DOOR_NAMES = {
    [0] = 'frontLeft', [1] = 'frontRight', [2] = 'rearLeft', [3] = 'rearRight',
    [4] = 'hood', [5] = 'trunk', [6] = 'back', [7] = 'back2',
}

local LOCK_STATES = {
    [0] = 'none', [1] = 'unlocked', [2] = 'locked', [3] = 'lockedForPlayer',
    [4] = 'lockedPlayerInside', [7] = 'lockedButCanBeDamaged',
}

--- Find the vehicle a call means: an explicit one, the player's, or the closest.
---@return number? vehicle, string? err
local function resolveVehicle(args)
    if args.netId or args.entity then return SDMCP.resolveEntity(args) end

    local playerPed = ped()
    local vehicle = GetVehiclePedIsIn(playerPed, false)

    -- Falling back to the last vehicle means "repair my car" still works while
    -- standing next to it, which is when you usually want to say it.
    if vehicle == 0 then vehicle = GetVehiclePedIsIn(playerPed, true) end

    if vehicle == 0 or not DoesEntityExist(vehicle) then
        local closest, closestDistance = 0, tonumber(args.searchRadius) or 15.0
        local origin = GetEntityCoords(playerPed)
        local handle, entity = FindFirstVehicle()
        local more = true

        repeat
            if DoesEntityExist(entity) then
                local distance = #(origin - GetEntityCoords(entity))

                if distance < closestDistance then
                    closest, closestDistance = entity, distance
                end
            end

            more, entity = FindNextVehicle(handle)
        until not more

        EndFindVehicle(handle)

        vehicle = closest
    end

    if vehicle == 0 or not DoesEntityExist(vehicle) then
        return nil, 'no vehicle found - sit in one, stand near one, or pass netId/entity'
    end

    return vehicle
end

local function vehicleInfo(vehicle)
    local model = GetEntityModel(vehicle)
    local coords = GetEntityCoords(vehicle)

    local mods = {}
    for name, index in pairs(MOD_TYPES) do
        local fitted = GetVehicleMod(vehicle, index)

        if fitted and fitted ~= -1 then
            mods[name] = { index = index, value = fitted, of = GetNumVehicleMods(vehicle, index) }
        end
    end

    local doors = {}
    for index = 0, GetNumberOfVehicleDoors(vehicle) - 1 do
        doors[DOOR_NAMES[index] or tostring(index)] = {
            open = GetVehicleDoorAngleRatio(vehicle, index) > 0.05,
            broken = IsVehicleDoorDamaged(vehicle, index),
        }
    end

    local tyres, wheels = {}, try(GetVehicleNumberOfWheels, vehicle) or 4
    for index = 0, wheels - 1 do
        tyres[index] = { burst = IsVehicleTyreBurst(vehicle, index, false), flat = IsVehicleTyreBurst(vehicle, index, true) }
    end

    local occupants = {}
    for seat = -1, GetVehicleMaxNumberOfPassengers(vehicle) - 1 do
        local occupant = GetPedInVehicleSeat(vehicle, seat)

        if occupant ~= 0 and DoesEntityExist(occupant) then
            occupants[#occupants + 1] = {
                seat = seat,
                ped = occupant,
                isPlayer = IsPedAPlayer(occupant),
                serverId = IsPedAPlayer(occupant) and GetPlayerServerId(NetworkGetPlayerIndexFromPed(occupant)) or nil,
            }
        end
    end

    local primary, secondary = GetVehicleColours(vehicle)
    local pearl, wheelColour = GetVehicleExtraColours(vehicle)

    local extras = {}
    for index = 0, 20 do
        if DoesExtraExist(vehicle, index) then
            extras[index] = IsVehicleExtraTurnedOn(vehicle, index)
        end
    end

    return {
        entity = vehicle,
        netId = NetworkGetEntityIsNetworked(vehicle) and NetworkGetNetworkIdFromEntity(vehicle) or nil,
        model = model & 0xFFFFFFFF,
        displayName = GetDisplayNameFromVehicleModel(model),
        make = try(GetMakeNameFromVehicleModel, model),
        class = GetVehicleClass(vehicle),
        plate = GetVehicleNumberPlateText(vehicle),
        coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
        heading = round(GetEntityHeading(vehicle)),
        health = {
            engine = round(GetVehicleEngineHealth(vehicle)),
            body = round(GetVehicleBodyHealth(vehicle)),
            petrolTank = round(GetVehiclePetrolTankHealth(vehicle)),
            entity = GetEntityHealth(vehicle),
        },
        fuel = round(try(GetVehicleFuelLevel, vehicle), 1),
        -- Fuel resources almost universally keep the real value in a statebag
        -- rather than the native, so both are reported and they often disagree.
        fuelState = NetworkGetEntityIsNetworked(vehicle) and Entity(vehicle).state.fuel or nil,
        dirtLevel = round(GetVehicleDirtLevel(vehicle), 1),
        engineOn = GetIsVehicleEngineRunning(vehicle),
        locked = LOCK_STATES[GetVehicleDoorLockStatus(vehicle)] or GetVehicleDoorLockStatus(vehicle),
        speedKmh = round(GetEntitySpeed(vehicle) * 3.6, 1),
        colours = { primary = primary, secondary = secondary, pearlescent = pearl, wheel = wheelColour },
        wheelType = GetVehicleWheelType(vehicle),
        livery = GetVehicleLivery(vehicle),
        windowTint = GetVehicleWindowTint(vehicle),
        mods = mods,
        extras = extras,
        doors = doors,
        tyres = tyres,
        occupants = occupants,
    }
end

Methods.vehicle = function(args)
    local action = args.action or 'info'

    local vehicle, err = resolveVehicle(args)
    if not vehicle then return nil, err end

    if action == 'info' then
        return vehicleInfo(vehicle)
    end

    if action == 'repair' then
        SetVehicleFixed(vehicle)
        SetVehicleDeformationFixed(vehicle)
        SetVehicleUndriveable(vehicle, false)
        SetVehicleEngineHealth(vehicle, 1000.0)
        SetVehicleBodyHealth(vehicle, 1000.0)
        SetVehiclePetrolTankHealth(vehicle, 1000.0)
        SetVehicleDirtLevel(vehicle, 0.0)

        for index = 0, (try(GetVehicleNumberOfWheels, vehicle) or 4) - 1 do
            SetVehicleTyreFixed(vehicle, index)
        end

        return { repaired = true, health = vehicleInfo(vehicle).health }
    end

    if action == 'damage' then
        -- Deliberate, reproducible damage. Waiting for a crash to produce the
        -- right engine health is not a test, it is a hobby.
        if args.engine then SetVehicleEngineHealth(vehicle, tonumber(args.engine) + 0.0) end
        if args.body then SetVehicleBodyHealth(vehicle, tonumber(args.body) + 0.0) end
        if args.petrolTank then SetVehiclePetrolTankHealth(vehicle, tonumber(args.petrolTank) + 0.0) end
        if args.dirt then SetVehicleDirtLevel(vehicle, tonumber(args.dirt) + 0.0) end

        if args.tyre then
            SetVehicleTyreBurst(vehicle, math.floor(tonumber(args.tyre)), args.tyreFullyPopped ~= false, 1000.0)
        end

        if args.window then SmashVehicleWindow(vehicle, math.floor(tonumber(args.window))) end

        if args.door then SetVehicleDoorBroken(vehicle, math.floor(tonumber(args.door)), true) end

        if args.explode then NetworkExplodeVehicle(vehicle, true, false, false) end

        return { damaged = true, health = vehicleInfo(vehicle).health }
    end

    if action == 'fuel' then
        local level = tonumber(args.fuel)
        if not level then return nil, 'fuel (0-100) is required' end

        SetVehicleFuelLevel(vehicle, level + 0.0)
        DecorSetFloat(vehicle, 'fuel', level + 0.0)

        -- Statebag last: this is the value every modern fuel resource reads, so
        -- it is the one that has to stick.
        if NetworkGetEntityIsNetworked(vehicle) then
            Entity(vehicle).state:set('fuel', level + 0.0, true)
        end

        return { fuel = level, note = 'set via native, decor and statebag - whichever your fuel resource reads' }
    end

    if action == 'plate' then
        if type(args.plate) ~= 'string' then return nil, 'plate must be a string' end

        SetVehicleNumberPlateText(vehicle, args.plate)

        return { plate = GetVehicleNumberPlateText(vehicle) }
    end

    if action == 'mods' then
        SetVehicleModKit(vehicle, 0)

        local applied = {}

        if args.performance == 'max' then
            for _, index in ipairs(PERFORMANCE_MODS) do
                local best = GetNumVehicleMods(vehicle, index) - 1

                if best >= 0 then
                    SetVehicleMod(vehicle, index, best, false)
                    applied[tostring(index)] = best
                end
            end

            ToggleVehicleMod(vehicle, 18, true)
        end

        for name, value in pairs(args.mods or {}) do
            local index = MOD_TYPES[name] or tonumber(name)

            if index then
                SetVehicleMod(vehicle, index, math.floor(tonumber(value)), false)
                applied[name] = value
            end
        end

        if args.colours then
            -- Fall back to the colour already on the car, not 0. Defaulting to 0
            -- meant "set the primary" silently repainted the secondary black.
            local currentPrimary, currentSecondary = GetVehicleColours(vehicle)

            SetVehicleColours(
                vehicle,
                math.floor(tonumber(args.colours.primary) or currentPrimary),
                math.floor(tonumber(args.colours.secondary) or currentSecondary)
            )
        end

        if args.livery then SetVehicleLivery(vehicle, math.floor(tonumber(args.livery))) end
        if args.wheelType then SetVehicleWheelType(vehicle, math.floor(tonumber(args.wheelType))) end
        if args.windowTint then SetVehicleWindowTint(vehicle, math.floor(tonumber(args.windowTint))) end

        if args.neon then
            -- enabled defaults to true so `neon = { r, g, b }` still just works,
            -- but passing enabled = false is now the way to turn neon back off.
            local on = args.neon.enabled ~= false

            for index = 0, 3 do SetVehicleNeonLightEnabled(vehicle, index, on) end

            if on then
                SetVehicleNeonLightsColour(
                    vehicle,
                    math.floor(tonumber(args.neon.r) or 255),
                    math.floor(tonumber(args.neon.g) or 0),
                    math.floor(tonumber(args.neon.b) or 255)
                )
            end
        end

        return { applied = applied, mods = vehicleInfo(vehicle).mods }
    end

    if action == 'extras' then
        for index, enabled in pairs(args.extras or {}) do
            local slot = math.floor(tonumber(index))

            if DoesExtraExist(vehicle, slot) then
                -- SetVehicleExtra is inverted: 0 enables, 1 disables. This has
                -- caught everyone who has ever touched it exactly once.
                SetVehicleExtra(vehicle, slot, enabled and 0 or 1)
            end
        end

        return { extras = vehicleInfo(vehicle).extras }
    end

    if action == 'doors' then
        local index = args.door and math.floor(tonumber(args.door)) or nil

        if args.open == false then
            if index then SetVehicleDoorShut(vehicle, index, false) else SetVehicleDoorsShut(vehicle, false) end
        else
            if index then
                SetVehicleDoorOpen(vehicle, index, false, false)
            else
                for door = 0, GetNumberOfVehicleDoors(vehicle) - 1 do
                    SetVehicleDoorOpen(vehicle, door, false, false)
                end
            end
        end

        return { doors = vehicleInfo(vehicle).doors }
    end

    if action == 'lock' then
        local state = args.locked == false and 1 or 2

        SetVehicleDoorsLocked(vehicle, state)

        return { locked = LOCK_STATES[state] }
    end

    if action == 'engine' then
        local on = args.on ~= false

        SetVehicleEngineOn(vehicle, on, true, false)

        return { engineOn = on }
    end

    if action == 'seat' then
        local seat = args.seat and math.floor(tonumber(args.seat)) or -1

        TaskWarpPedIntoVehicle(ped(), vehicle, seat)
        Wait(150)

        return { seat = seat, seated = GetVehiclePedIsIn(ped(), false) == vehicle }
    end

    if action == 'flip' then
        local coords = GetEntityCoords(vehicle)

        SetEntityRotation(vehicle, 0.0, 0.0, GetEntityHeading(vehicle), 2, true)
        SetEntityCoords(vehicle, coords.x, coords.y, coords.z + 0.5, false, false, false, false)

        return { flipped = true }
    end

    if action == 'freeze' then
        FreezeEntityPosition(vehicle, args.frozen ~= false)

        return { frozen = args.frozen ~= false }
    end

    if action == 'speed' then
        local speed = tonumber(args.speed) or 0.0

        SetVehicleEngineOn(vehicle, true, true, false)
        SetVehicleForwardSpeed(vehicle, speed + 0.0)

        return { speed = speed }
    end

    return nil, ('unknown vehicle action: %s'):format(tostring(action))
end

-------------------------------------------------------------------------------
-- Peds
-------------------------------------------------------------------------------

Methods.ped = function(args)
    local action = args.action or 'info'
    local subject = ped()

    -- Every action defaults to the player, but all of them work on any ped, so
    -- a spawned NPC can be posed and tasked the same way.
    if args.netId or args.entity then
        local entity, err = SDMCP.resolveEntity(args)
        if not entity then return nil, err end

        subject = entity
    end

    if action == 'info' then
        local coords = GetEntityCoords(subject)

        return {
            entity = subject,
            isPlayer = IsPedAPlayer(subject),
            model = GetEntityModel(subject) & 0xFFFFFFFF,
            coords = { x = round(coords.x), y = round(coords.y), z = round(coords.z) },
            heading = round(GetEntityHeading(subject)),
            health = GetEntityHealth(subject),
            maxHealth = GetEntityMaxHealth(subject),
            armour = GetPedArmour(subject),
            dead = IsEntityDead(subject),
            ragdoll = IsPedRagdoll(subject),
            invincible = IsPedAPlayer(subject) and try(GetPlayerInvincible, PlayerId()) or nil,
            inVehicle = IsPedInAnyVehicle(subject, false),
            weapon = GetSelectedPedWeapon(subject),
            inCover = IsPedInCover(subject, false),
            speed = round(GetEntitySpeed(subject), 2),
        }
    end

    if action == 'anim' then
        local dict, name = args.dict, args.anim
        if type(dict) ~= 'string' or type(name) ~= 'string' then return nil, 'dict and anim are required' end

        RequestAnimDict(dict)

        local deadline = GetGameTimer() + 5000
        while not HasAnimDictLoaded(dict) do
            if GetGameTimer() > deadline then return nil, ('anim dict %q never loaded - check the name'):format(dict) end
            Wait(10)
        end

        TaskPlayAnim(
            subject, dict, name,
            tonumber(args.blendIn) or 8.0, tonumber(args.blendOut) or -8.0,
            math.floor(tonumber(args.duration) or -1),
            math.floor(tonumber(args.flag) or 1),
            0.0, false, false, false
        )

        Wait(100)

        return { playing = IsEntityPlayingAnim(subject, dict, name, 3), dict = dict, anim = name }
    end

    if action == 'scenario' then
        if type(args.scenario) ~= 'string' then return nil, 'scenario is required, e.g. "WORLD_HUMAN_SMOKING"' end

        ClearPedTasksImmediately(subject)
        TaskStartScenarioInPlace(subject, args.scenario, 0, true)

        return { scenario = args.scenario }
    end

    if action == 'ragdoll' then
        local duration = math.floor(tonumber(args.duration) or 3000)

        SetPedToRagdoll(subject, duration, duration, 0, true, true, false)

        return { ragdoll = true, durationMs = duration }
    end

    if action == 'clear_tasks' then
        if args.immediate then ClearPedTasksImmediately(subject) else ClearPedTasks(subject) end
        ClearPedSecondaryTask(subject)

        return { cleared = true }
    end

    if action == 'enter_vehicle' then
        local vehicle, vehicleErr = resolveVehicle(args)
        if not vehicle then return nil, vehicleErr end

        local seat = args.seat and math.floor(tonumber(args.seat)) or -1

        if args.warp then
            TaskWarpPedIntoVehicle(subject, vehicle, seat)
        else
            TaskEnterVehicle(subject, vehicle, math.floor(tonumber(args.timeoutMs) or 10000), seat, 2.0, 1, 0)
        end

        Wait(args.warp and 150 or 1500)

        return { inVehicle = GetVehiclePedIsIn(subject, false) == vehicle, seat = seat }
    end

    if action == 'exit_vehicle' then
        TaskLeaveVehicle(subject, GetVehiclePedIsIn(subject, false), args.teleport and 16 or 0)
        Wait(1200)

        return { inVehicle = IsPedInAnyVehicle(subject, false) }
    end

    if action == 'invincible' then
        local enabled = args.enabled ~= false

        SetEntityInvincible(subject, enabled)

        if IsPedAPlayer(subject) then SetPlayerInvincible(PlayerId(), enabled) end

        return { invincible = enabled }
    end

    if action == 'freeze' then
        local frozen = args.frozen ~= false

        FreezeEntityPosition(subject, frozen)

        if IsPedAPlayer(subject) then SetPlayerControl(PlayerId(), not frozen, 0) end

        return { frozen = frozen }
    end

    if action == 'health' then
        if args.health then SetEntityHealth(subject, math.floor(tonumber(args.health))) end
        if args.armour then SetPedArmour(subject, math.floor(tonumber(args.armour))) end

        return { health = GetEntityHealth(subject), armour = GetPedArmour(subject) }
    end

    if action == 'model' then
        if type(args.model) ~= 'string' then return nil, 'model is required' end
        if not IsPedAPlayer(subject) then return nil, 'model changes apply to the player ped only' end

        local hash = joaat(args.model)

        if not IsModelInCdimage(hash) then return nil, ('unknown ped model: %s'):format(args.model) end
        if not SDMCP.loadModel(hash) then return nil, 'model never streamed in' end

        SetPlayerModel(PlayerId(), hash)
        SetPedDefaultComponentVariation(ped())
        SetModelAsNoLongerNeeded(hash)

        return {
            model = args.model,
            note = 'an appearance resource (illenium-appearance, fivem-appearance) will restore the saved skin on the next sync',
        }
    end

    if action == 'component' then
        -- Clothing slots, for reproducing "this outfit breaks the prop" bugs.
        for component, value in pairs(args.components or {}) do
            SetPedComponentVariation(
                subject,
                math.floor(tonumber(component)),
                math.floor(tonumber(value.drawable) or 0),
                math.floor(tonumber(value.texture) or 0),
                math.floor(tonumber(value.palette) or 0)
            )
        end

        for prop, value in pairs(args.props or {}) do
            if value.drawable == -1 then
                ClearPedProp(subject, math.floor(tonumber(prop)))
            else
                SetPedPropIndex(
                    subject,
                    math.floor(tonumber(prop)),
                    math.floor(tonumber(value.drawable) or 0),
                    math.floor(tonumber(value.texture) or 0),
                    true
                )
            end
        end

        return { applied = true }
    end

    return nil, ('unknown ped action: %s'):format(tostring(action))
end

-------------------------------------------------------------------------------
-- Weapons
-------------------------------------------------------------------------------

--- Weapon hashes to check when listing. qbx_core already ships the canonical
--- list, so it is asked first; the fallback is only there so this op still says
--- something useful on a box without qbx.
local FALLBACK_WEAPONS = {
    'WEAPON_UNARMED', 'WEAPON_KNIFE', 'WEAPON_BAT', 'WEAPON_CROWBAR', 'WEAPON_HAMMER',
    'WEAPON_PISTOL', 'WEAPON_COMBATPISTOL', 'WEAPON_APPISTOL', 'WEAPON_HEAVYPISTOL',
    'WEAPON_SMG', 'WEAPON_MICROSMG', 'WEAPON_ASSAULTRIFLE', 'WEAPON_CARBINERIFLE',
    'WEAPON_PUMPSHOTGUN', 'WEAPON_SNIPERRIFLE', 'WEAPON_STUNGUN', 'WEAPON_FLASHLIGHT',
}

local function weaponList()
    local ok, weapons = pcall(function() return exports.qbx_core:GetWeapons() end)

    if ok and type(weapons) == 'table' and next(weapons) then return weapons, 'qbx_core' end

    local out = {}
    for _, name in ipairs(FALLBACK_WEAPONS) do out[joaat(name)] = { name = name:lower() } end

    return out, 'builtin'
end

Methods.weapon = function(args)
    local action = args.action or 'current'
    local playerPed = ped()

    if action == 'current' then
        local _, hash = GetCurrentPedWeapon(playerPed, true)

        return {
            hash = hash or GetSelectedPedWeapon(playerPed),
            ammo = GetAmmoInPedWeapon(playerPed, GetSelectedPedWeapon(playerPed)),
            armed = IsPedArmed(playerPed, 7),
        }
    end

    if action == 'list' then
        local weapons, source = weaponList()
        local held = {}

        for hash, data in pairs(weapons) do
            local numeric = tonumber(hash) or joaat(tostring(hash))

            if HasPedGotWeapon(playerPed, numeric, false) then
                held[#held + 1] = {
                    name = type(data) == 'table' and (data.name or data.label) or tostring(data),
                    hash = numeric & 0xFFFFFFFF,
                    ammo = GetAmmoInPedWeapon(playerPed, numeric),
                }
            end
        end

        return { held = held, count = #held, checkedAgainst = source }
    end

    if action == 'give' then
        if type(args.weapon) ~= 'string' then return nil, 'weapon is required, e.g. "WEAPON_PISTOL"' end

        local hash = joaat(args.weapon)

        if not IsWeaponValid(hash) then return nil, ('not a valid weapon: %s'):format(args.weapon) end

        GiveWeaponToPed(playerPed, hash, math.floor(tonumber(args.ammo) or 250), false, args.equip ~= false)

        if args.equip ~= false then SetCurrentPedWeapon(playerPed, hash, true) end

        return {
            weapon = args.weapon,
            has = HasPedGotWeapon(playerPed, hash, false),
            ammo = GetAmmoInPedWeapon(playerPed, hash),
            note = 'ox_inventory owns the weapon list; this is a raw give and the inventory will not show it',
        }
    end

    if action == 'ammo' then
        local hash = args.weapon and joaat(args.weapon) or GetSelectedPedWeapon(playerPed)

        SetPedAmmo(playerPed, hash, math.floor(tonumber(args.ammo) or 100))

        return { hash = hash & 0xFFFFFFFF, ammo = GetAmmoInPedWeapon(playerPed, hash) }
    end

    -- Deleting a weapon the ped is still holding inside a running task crashes the
    -- game (GTA5.exe+16A275F): player_attack equips a weapon and leaves a combat
    -- task running against it, and the next `weapon remove` frees it underneath.
    -- Stow to unarmed and drop the tasks first, so nothing holds the reference.
    local function disarmSafely()
        ClearPedTasks(playerPed)
        SetCurrentPedWeapon(playerPed, joaat('WEAPON_UNARMED'), true)
        Wait(0)
    end

    if action == 'remove' then
        if type(args.weapon) ~= 'string' then return nil, 'weapon is required' end

        disarmSafely()
        RemoveWeaponFromPed(playerPed, joaat(args.weapon))

        return { removed = args.weapon }
    end

    if action == 'remove_all' then
        disarmSafely()
        RemoveAllPedWeapons(playerPed, true)

        return { removed = 'all' }
    end

    return nil, ('unknown weapon action: %s'):format(tostring(action))
end

-------------------------------------------------------------------------------
-- Interaction
--
-- The ways a player actually triggers a resource: using an item, typing a
-- command, or the NUI posting a message. Reproducing those exactly is the
-- difference between testing the resource and testing a shortcut around it.
-------------------------------------------------------------------------------

Methods.interact = function(args)
    local action = args.action or 'use_item'

    if action == 'use_item' or action == 'use_slot' then
        if GetResourceState('ox_inventory') ~= 'started' then
            return nil, 'ox_inventory is not started'
        end

        local slot = tonumber(args.slot)

        if not slot then
            if type(args.item) ~= 'string' then return nil, 'item or slot is required' end

            local found = try(function() return exports.ox_inventory:Search('slots', args.item) end)

            if type(found) ~= 'table' or not found[1] then
                return nil, ('%s is not in the inventory'):format(args.item)
            end

            slot = found[1].slot
        end

        exports.ox_inventory:useSlot(slot)

        -- Item use goes client -> server -> client, so the effect is never
        -- visible on the same frame. Settling here is what stops the caller
        -- reading a false negative and concluding the item is broken.
        Wait(math.floor(tonumber(args.settleMs) or 1200))

        return { usedSlot = slot, item = args.item, note = 'waited for the round trip; assert the effect now' }
    end

    if action == 'command' then
        if type(args.command) ~= 'string' then return nil, 'command is required' end

        ExecuteCommand(args.command)
        Wait(math.floor(tonumber(args.settleMs) or 500))

        return { executed = args.command }
    end

    if action == 'chat' then
        if type(args.message) ~= 'string' then return nil, 'message is required' end

        TriggerServerEvent('chat:addMessage', { args = { args.message } })
        ExecuteCommand(('say %s'):format(args.message))

        return { said = args.message }
    end

    if action == 'nui_message' then
        -- Drives a NUI that listens on window.addEventListener('message'). This
        -- is the only Lua-side way into a NUI; there is no native that invokes a
        -- RegisterNUICallback, so the reverse direction needs real input.
        if type(args.message) ~= 'table' then return nil, 'message must be an object' end

        SendNUIMessage(args.message)

        if args.focus ~= nil then
            SetNuiFocus(args.focus and true or false, args.cursor ~= false)
        end

        Wait(math.floor(tonumber(args.settleMs) or 300))

        return { sent = true, nuiFocused = IsNuiFocused() }
    end

    if action == 'notify' then
        if GetResourceState('ox_lib') ~= 'started' then return nil, 'ox_lib is not started' end

        TriggerEvent('ox_lib:notify', {
            title = args.title or 'sd-mcp',
            description = args.message or '',
            type = args.type or 'inform',
        })

        return { notified = true }
    end

    return nil, ('unknown interact action: %s'):format(tostring(action))
end

-------------------------------------------------------------------------------
-- Exports
-------------------------------------------------------------------------------

--- Call any client export by name.
---
--- Structurally the same as writing a one-line eval chunk, but it cannot be
--- mistyped into something destructive, it reports a missing resource properly,
--- and the arguments stay real JSON instead of being spliced into source.
Methods.export_call = function(args)
    if type(args.resource) ~= 'string' or type(args.method) ~= 'string' then
        return nil, 'resource and method are required'
    end

    local state = GetResourceState(args.resource)

    if state ~= 'started' then
        return nil, ('%s is %s, not started'):format(args.resource, state)
    end

    local target = exports[args.resource]
    local fn = target and target[args.method]

    if type(fn) ~= 'function' then
        return nil, ('%s has no export %q'):format(args.resource, args.method)
    end

    local returned = table.pack(pcall(fn, target, table.unpack(args.args or {})))

    if not returned[1] then
        return nil, ('export %s:%s errored: %s'):format(args.resource, args.method, tostring(returned[2]))
    end

    local values = {}
    for index = 2, returned.n do values[index - 1] = SDMCP.sanitize(returned[index]) end

    return { resource = args.resource, method = args.method, returned = values, count = returned.n - 1 }
end
