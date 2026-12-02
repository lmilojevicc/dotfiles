return {
  "FylerOrg/fyler.nvim",
  -- Directory edits (`nvim .`, `:e dir/`) have to open the finder at startup.
  lazy = false,

  --stylua: ignore
  keys = {
    { "<leader>ee", function() require("fyler").toggle({ kind = "split_left_most" }) end, desc = " Open/close file tree", },
  },

  opts = {
    kind = "split_left_most",
    -- Fyler defaults split kinds to 25% of the screen, which is very wide on a
    -- large display; a fixed column count keeps the tree readable everywhere.
    kind_presets = { split_left_most = { width = 30 } },
    use_as_default_explorer = true,
    integrations = { icon = "mini_icons" },
    extensions = {
      git = { enabled = true },
      trash = { enabled = true },
      watcher = { enabled = true },
    },
  },
}
