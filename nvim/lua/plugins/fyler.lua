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
    -- large display. This width is only a floor: the extension below widens the
    -- split until the widest rendered row fits.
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

    local floor_width = opts.kind_presets.split_left_most.width

    -- Fyler conceals the `/<id> ` marker and draws decorations as virtual text,
    -- so measure each line without the marker plus its decoration width.
    local function fit_width(win_id, force)
      if not win_id or not vim.api.nvim_win_is_valid(win_id) then
        return
      end
      local buf_id = vim.api.nvim_win_get_buf(win_id)
      local win_info = vim.fn.getwininfo(win_id)[1]
      if not win_info then
        return
      end

      local inline = {}
      local ns = vim.api.nvim_create_namespace("FylerDecorationsBuf" .. buf_id)
      for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(buf_id, ns, 0, -1, { details = true })) do
        local row, details = mark[2] + 1, mark[4]
        if details.virt_text and not details.virt_text_win_col then
          local width = 0
          for _, chunk in ipairs(details.virt_text) do
            width = width + vim.fn.strdisplaywidth(chunk[1])
          end
          inline[row] = (inline[row] or 0) + width
        end
      end

      local base_width, content_width = 0, 0
      for row, line in ipairs(vim.api.nvim_buf_get_lines(buf_id, 0, -1, false)) do
        local width = vim.fn.strdisplaywidth((line:gsub("/%d+ ", "", 1)))
        base_width = math.max(base_width, width)
        content_width = math.max(content_width, width + (inline[row] or 0))
      end

      local target = math.max(content_width + win_info.textoff + 1, floor_width)
      if target > vim.o.columns then
        target = vim.o.columns
      end

      -- git status lands async and drops out for a tick on each refresh, so only
      -- a narrower tree may shrink the split; decorations may grow it.
      local last_base_width = vim.b[buf_id].fyler_fit_base
      vim.b[buf_id].fyler_fit_base = base_width
      local narrower = last_base_width and base_width < last_base_width
      local current_width = vim.api.nvim_win_get_width(win_id)
      if current_width ~= target and (force or narrower or target > current_width) then
        vim.api.nvim_win_set_config(win_id, { width = target })
      end
    end

    require("fyler.extensions").register({
      name = "fit_width",
      hooks = {
        finder_refresh_post = function(instance)
          vim.schedule(function()
            fit_width(instance.win_id)
          end)
        end,
      },
    })

    -- fyler.decorations indexes the `Fyler` global that setup() defines.
    require("fyler").setup(opts)

    -- git status arrives asynchronously after finder_refresh_post, so refit after
    -- each decoration render.
    local decorations = require("fyler.decorations")
    local render = decorations.render
    if type(render) == "function" then
      decorations.render = function(instance, state)
        render(instance, state)
        fit_width(instance.win_id)
      end
    end

    -- Fyler resets the width to the preset on VimResized, so refit after it: the
    -- schedule is what defers us past fyler's handler.
    vim.api.nvim_create_autocmd("VimResized", {
      group = vim.api.nvim_create_augroup("fyler_fit_width", { clear = true }),
      callback = function()
        vim.schedule(function()
          for _, win_id in ipairs(vim.api.nvim_list_wins()) do
            if vim.bo[vim.api.nvim_win_get_buf(win_id)].filetype == "fyler_finder" then
              fit_width(win_id, true)
            end
          end
        end)
      end,
    })
  end,
}
