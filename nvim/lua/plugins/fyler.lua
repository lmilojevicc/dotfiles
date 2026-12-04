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
    ui = { hidden_items = { switches = {} } },
    integrations = { icon = "mini_icons" },
    extensions = {
      git = { enabled = true },
      hidden = { enabled = true },
      trash = { enabled = true },
      watcher = { enabled = true },
    },
  },

  config = function(_, opts)
    -- Name "hidden" sorts after "git" so NonText wins over git name highlights.
    require("fyler.extensions").register({
      name = "hidden",
      decorations = {
        provide = function(ctx)
          local root = ctx.instance.state.pseudo_root_path
          local cells = {}
          for _, entry in ipairs(ctx.entries) do
            local rel = vim.fs.relpath(root, entry.path) or entry.name
            if rel:match("^%.") or rel:match("/%.") then
              cells[entry.id] = { entry_hl = "NonText" }
            end
          end
          return cells
        end,
      },
    })
    require("fyler").setup(opts)
  end,
}
