// Single source of truth for slash commands (used by the protected /admin/register-commands route).
const str = (name, description, extra = {}) => ({ type: 3, name, description, required: true, ...extra });
const username = str("username", "Roblox username", { min_length: 3, max_length: 32 });
const id = (name, description) => str(name, description, { min_length: 1, max_length: 15 });
const GUILD_ONLY = [0];

export const COMMANDS = [
  { name: "account", description: "Look up a public Roblox account", options: [username] },
  { name: "verify", description: "Verify and link your Roblox account", options: [
    { type: 1, name: "start", description: "Start verification", options: [username] },
    { type: 1, name: "confirm", description: "Confirm the code in your Roblox profile" }
  ]},
  { name: "unlink", description: "Unlink a Roblox account", options: [
    { type: 3, name: "username", description: "Which account (only needed if you linked several)", required: false, min_length: 3, max_length: 32 }
  ]},
  { name: "group", description: "Configure Roblox group synchronization", default_member_permissions: "32", contexts: GUILD_ONLY, options: [
    { type: 1, name: "add", description: "Add a Roblox group", options: [id("group_id", "Roblox group ID")] },
    { type: 1, name: "list", description: "List configured groups" },
    { type: 1, name: "remove", description: "Remove a configured group (only when it has no binds)", options: [id("group_id", "Roblox group ID")] },
    { type: 1, name: "bind", description: "Give a Discord role to every member of a Roblox group", options: [
      id("group_id", "Roblox group ID"),
      { type: 8, name: "discord_role", description: "Discord role to assign", required: true }
    ]},
    { type: 1, name: "import", description: "Create Discord roles for every rank of a Roblox group and bind them", options: [
      id("group_id", "Roblox group ID"),
      { type: 5, name: "include_guest", description: "Also import the Guest rank (rank 0). Default: no", required: false },
      { type: 5, name: "sync_existing", description: "Also sync members who already synced here. Default: no", required: false }
    ]},
    { type: 1, name: "unbind", description: "Remove a group bind, or a rank bind when roblox_role_id is given", options: [
      id("group_id", "Roblox group ID"),
      { type: 8, name: "discord_role", description: "Discord role to stop assigning", required: true },
      { ...id("roblox_role_id", "Roblox group role ID of a rank bind (leave empty for the group bind)"), required: false }
    ]},
    { type: 1, name: "map", description: "Map a Roblox group role ID to a Discord role", options: [
      id("group_id", "Roblox group ID"),
      id("roblox_role_id", "Roblox group role ID (not the rank number)"),
      { type: 8, name: "discord_role", description: "Discord role to assign", required: true }
    ]}
  ]},
  // Members can sync themselves; syncing someone else needs Manage Server (checked at runtime).
  { name: "sync", description: "Synchronize Discord roles from Roblox group roles", contexts: GUILD_ONLY, options: [
    { type: 6, name: "member", description: "Member to synchronize (requires Manage Server)", required: false }
  ]},
  // Posts the public Verify / Sync / Unlink panel. Settings are entered in a popup; "Edit panel" is a right-click action on the message.
  { name: "panel", description: "Post the verification panel", default_member_permissions: "32", contexts: GUILD_ONLY, options: [
    { type: 1, name: "send", description: "Post a verification panel in a channel", options: [
      { type: 7, name: "channel", description: "Where to post the panel", required: true, channel_types: [0, 5] }
    ]}
  ]},
  { type: 3, name: "Edit panel", default_member_permissions: "32", contexts: GUILD_ONLY },
  { name: "gamepass", description: "Best-effort public Game Pass ownership check", options: [
    username, id("gamepass_id", "Game Pass ID")
  ]}
];
