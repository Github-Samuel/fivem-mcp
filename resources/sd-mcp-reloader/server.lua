--- Restart sd-mcp from outside sd-mcp.
---
--- sd-mcp cannot restart itself. It owns an HTTP handler, and stopping the
--- resource that owns the handler - from its own request, from its own timer,
--- by native or by console command - tears down a Lua state that the scripting
--- core still holds references into. On this build that is either
---
---   Assertion failure: refIt != bookmarkRefs.resourceInsertionIterators.end()
---
--- or a plain SIGSEGV a moment after the restart appears to have succeeded.
--- Both take the whole server down; both were observed rather than guessed.
---
--- A console `restart sd-mcp` typed by a human works fine, because the stop
--- runs in someone else's context. That is all this resource is: someone else's
--- context, thirty lines long, so the edit-test loop on the bridge itself does
--- not need a full server restart.

local TARGET = 'sd-mcp'

--- Fired by sd-mcp. Deliberately not a net event: nothing outside the server
--- should be able to bounce the bridge.
AddEventHandler('sd-mcp:reload', function(action)
    action = action == 'stop' and 'stop' or 'restart'

    -- The timer belongs to *this* resource, so when it fires, sd-mcp is not
    -- executing anything at all - which is the entire point. A second is well
    -- past the request that asked for this.
    SetTimeout(1000, function()
        local before = GetResourceState(TARGET)

        if before == 'missing' or before == 'unknown' then
            return print(('^1[sd-mcp-reloader]^7 no such resource: %s'):format(TARGET))
        end

        if before == 'started' then StopResource(TARGET) end

        if action ~= 'stop' then
            SetTimeout(500, function()
                StartResource(TARGET)

                print(('^2[sd-mcp-reloader]^7 %s: %s -> %s'):format(TARGET, before, GetResourceState(TARGET)))
            end)
        else
            print(('^2[sd-mcp-reloader]^7 %s: %s -> %s'):format(TARGET, before, GetResourceState(TARGET)))
        end
    end)
end)

AddEventHandler('onResourceStart', function(resource)
    if resource ~= GetCurrentResourceName() then return end

    print(('^2[sd-mcp-reloader]^7 ready - sd-mcp can now reload itself safely'))
end)
