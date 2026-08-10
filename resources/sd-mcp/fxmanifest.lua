fx_version 'cerulean'
game 'gta5'
lua54 'yes'

name 'sd-mcp'
author 'Samuel#0008'
version '2.0.0'
description 'Claude Code MCP bridge - remote execution, world control and observation for automated in-game testing.'

shared_scripts {
    'shared/util.lua',
}

-- main.lua first: it owns the op registry and the helpers the other two build
-- on, and Lua resolves those at load time.
client_scripts {
    'client/main.lua',
    'client/world.lua',
    'client/entities.lua',
    'client/scene.lua',
}

server_scripts {
    'server/main.lua',
    'server/verbs.lua',
    'server/data.lua',
}

files {
    'shared/**.lua',
}
