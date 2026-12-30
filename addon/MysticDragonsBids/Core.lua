-- Mystic Dragons Bids: start-up, game events, slash commands.
--   /mdkp              your DKP and what's open
--   /mdkp import       paste the approved sheet from the site (officers)
--   /mdkp export       copy tonight's results for the site (loot masters)
--   /mdkp test         practice alone with fake items and fake bidders
--   /mdkp test group   practice with your group: everyone gets the bid window, nothing is real
--   /mdkp show         reopen the windows
--   /mdkp history      every award (officers and loot masters), or your own
--   /mdkp balances     what everyone can spend (officers and the GM), or just you
--   /mdkp check        what works on this patch (send this to whoever maintains the addon)
--   /mdkp clear        forget results the site already has
--   /mdkp off | on    stop or restart bidding starting from loot windows (loot master)
--   /mdkp guild on|off  ask before starting when most of the group isn't in the guild (default on)
--   /mdkp night start|end|reopen  take attendance for the start / end of the night (also /mdkp raid start, /mdkpns, /mdkprs; it never starts on its own)
--   /mdkp bags on|off  take bid items into your bags as bidding opens (default on)
--   /mdkp guildloot [all]  raid coin and items you kept for the guild: what sold, what's owed
--   /mdkp guildloot paid 25g  log gold paid back some other way (guild bank deposits log themselves)
--   /mdkp nobids keep|roll  items nobody bids on: kept for the guild to disenchant (default), or rolled off
--   /mdkp lowloot on|off  loot below the bidding quality goes straight to your bags (default on)
--   /mdkp add [item]  put an item from your bags up for bids (shift-click it in)
--   /mdkp bid <name> <amount|pass>  enter a bid for a raider on the open item (voice bids, broken keyboards)
--   /mdkp scan        read every revealed Forever item for the site (run by hand, now and then)
--   /mdkp scan test   quick check of the item scan
--   /mdkp loot        what the open loot window reports (for troubleshooting)
--   /mdkp who         who the addon sees in your group (for troubleshooting)
--   /mdkp group <name>  label your nights (when two raids run the same night)
--   /mdkp start       start bidding anyway in a group that's mostly not guildies
--   /mdkp trades      items waiting to be traded to winners (/mdkp trades clear empties it)
--   /mdkp quality blue|purple  lowest item quality that opens bidding (blue is handy for dungeon tests)
--   /mdkp keep <days>  how long to keep old results on this PC (default 120, about a raid tier)
local addonName, ns = ...
local C, D, M, A, B, UI = ns.C, ns.D, ns.M, ns.A, ns.B, ns.UI

function ns.Print(msg) print("|cffCDB07CMD Bids|r " .. tostring(msg)) end
function ns.When(iso)
    local t = ns.D and ns.D.IsoToUnix(iso) or 0
    if t == 0 then return tostring(iso) end
    return ns.C.WhenET(t)
end

-- Show a held whisper in chat the way the game would have.
function ns.EchoWhisper(sender, text)
    local frame = DEFAULT_CHAT_FRAME
    local info = ChatTypeInfo and ChatTypeInfo["WHISPER"]
    local line = "[" .. tostring(sender) .. "] whispers: " .. tostring(text)
    if frame then frame:AddMessage(line, info and info.r or 1, info and info.g or 0.5, info and info.b or 1) end
end

-- Whispers: a bid to the loot master is handled once (on the event) and the chat filter just reads
-- the answer by line id, because the filter runs once per chat window.
local hold = {}
local function filter(_, _, msg, sender, ...)
    local lineID = select(9, ...)
    return lineID and hold[lineID] or false
end

local TEST_ITEMS = { 18713, 17193, 18608, 19169, 18821, 19147, 18609, 18876, 19168, 21134 }
local FAKE = { "Test Bidder", "Pretend Raider", "Fake Mage" }

local function startTest(group)
    local items, used = {}, {}
    while #items < 4 do
        local id = TEST_ITEMS[math.random(#TEST_ITEMS)]
        if not used[id] then used[id] = true; items[#items + 1] = { itemId = id }; if C_Item and C_Item.RequestLoadItemDataByID then C_Item.RequestLoadItemDataByID(id) end end
    end
    if group and not C.InGroup() then ns.Print("You aren't in a group. Doing a solo test instead."); group = false end
    local ok, why = A.Start(items, { test = true, solo = not group })
    if not ok then ns.Print(why); return end
    if not group then
        -- Fake bidders bid over a few seconds once an item opens. Two of them tie on the first item, so you can see a rebid.
        local sid = A.session.sid
        A.FakeBids = function(idx)
            for n, name in ipairs(FAKE) do
                C.After(1 + n, function()
                    if not A.session or A.session.ended or A.session.sid ~= sid then return end
                    if math.random() < 0.7 then A.Bid(name, sid, idx, idx == 1 and n <= 2 and 25 or math.random(1, 40), "test")
                    else A.Bid(name, sid, idx, "pass", "test") end
                end)
            end
        end
        ns.Print("Practice started: 4 fake items, 3 fake bidders. Click Start bidding on an item, bid or pass in the bid window, then try Last call and Award. End bidding throws it all away.")
    else
        ns.Print("Group practice started. Everyone with the addon gets the bid window. Nothing is real, and End bidding throws it all away.")
    end
end

local function status()
    local s = D.db.sheet
    if not s then ns.Print("No DKP sheet yet. An officer imports it with /mdkp import, and it spreads to everyone with the addon.") return end
    local can, why = D.Spendable(C.PlayerName())
    ns.Print("Sheet approved " .. ns.When(s.at) .. (s.by ~= "" and (" by " .. s.by) or "") .. ".")
    ns.Print(why or ("You have " .. can .. " DKP to spend."))
end

SLASH_MDBIDS1, SLASH_MDBIDS2 = "/mdkp", "/mdbids"
-- Shortcuts to start the night (take attendance): /mdkpns and /mdkprs.
SLASH_MDKPNS1, SLASH_MDKPNS2 = "/mdkpns", "/mdkprs"
SlashCmdList.MDKPNS = function() ns.N.StartFlow() end
SlashCmdList.MDBIDS = function(input)
    local cmd, rest = (input or ""):match("^%s*(%S*)%s*(.-)%s*$")
    cmd = cmd:lower()
    if cmd == "" then status()
    elseif cmd == "import" then
        UI.ShowText("Import DKP sheet", "On the site: Officer tools → DKP → Copy for the addon. Paste it here (Ctrl+V).", "", function(text)
            local sheet, why = D.ParseSheet(text)
            if not sheet then UI.TextError(why) return end
            D.SetSheet(sheet, true)
            UI.HideText()
            local n = 0; for _ in pairs(sheet.bal) do n = n + 1 end
            ns.Print("Imported the sheet approved " .. ns.When(sheet.at) .. ": " .. n .. " people. Sending it to everyone online with the addon.")
            M.SendSheet()
            UI.Refresh()
        end)
    elseif cmd == "export" then
        local text, n = D.ExportString()
        if n == 0 then ns.Print("No results to export yet.") return end
        UI.ShowText("Export results", n .. " result" .. (n == 1 and "" or "s") .. ". Ctrl+C, then paste on the site: Officer tools → DKP → Paste from the addon.", text)
    elseif cmd == "test" then startTest(rest:lower() == "group")
    elseif cmd == "show" then
        if A.session then UI.ShowLM() end
        if B.cur then UI.ShowBidder() end
        if not A.session and not B.cur then ns.Print("Nothing is open.") end
    elseif cmd == "history" or cmd == "h" then UI.ShowHistory()
    elseif cmd == "balances" or cmd == "bal" or cmd == "b" then UI.ShowBalances()
    elseif cmd == "check" then
        ns.Print("Version " .. C.VERSION .. ", game " .. tostring((select(4, GetBuildInfo()))) .. ":")
        for _, row in ipairs(C.Check()) do ns.Print(row[1] .. ": " .. (row[2] and "|cff7CD67Cworks|r" or "|cffD96A5FMISSING|r")) end
        local e = D.db.errors[1]
        if e then ns.Print("Last error: " .. e.msg) end
    elseif cmd == "clear" then ns.Print("Cleared " .. D.ClearResults() .. " old result(s).")
    elseif cmd == "keep" then
        local days = tonumber(rest)
        if days and days >= 14 and days <= 730 then
            D.db.opts.keepDays = math.floor(days)
            ns.Print("Keeping " .. D.db.opts.keepDays .. " days of results. Older ones drop off when the next sheet arrives.")
        elseif rest ~= "" then ns.Print("Pick a number of days between 14 and 730, like /mdkp keep 120.")
        else ns.Print("Keeping " .. (D.db.opts.keepDays or 120) .. " days of results (" .. #D.db.results .. " saved now). Change it with /mdkp keep <days>.") end
    elseif cmd == "night" or cmd == "raid" then
        rest = rest:lower()
        if rest == "start" then ns.N.StartFlow() elseif rest == "end" then ns.N.End("marked") elseif rest == "reopen" then ns.N.Reopen()
        else ns.Print((ns.N.Status()) .. ". /mdkp night start, /mdkp night end, /mdkp night reopen.") end
    elseif cmd == "bags" then
        if rest == "off" then D.db.opts.bags = false elseif rest == "on" then D.db.opts.bags = nil end
        ns.Print(D.db.opts.bags == false and "Bid items stay on the corpse and go straight to the winner (/mdkp bags on to take them into your bags)." or "Bid items go into your bags when bidding opens, and winners get them by trade (/mdkp bags off to leave them on the corpse).")
    elseif cmd == "scan" then
        if rest == "test" then ns.S.Test()
        elseif rest == "stop" then ns.S.running = false
        elseif rest == "" then ns.S.Full()
        else ns.Print("/mdkp scan reads every revealed Forever item for the site (a couple of minutes). /mdkp scan stop cancels it.") end
    elseif cmd == "loot" then
        -- Troubleshooting: what the game's loot window reports right now, and which loot APIs this patch has.
        local n = C.NumLootItems()
        ns.Print("Loot window: " .. n .. " slot" .. (n == 1 and "" or "s") .. (C.IsMasterLooter() and " (you're master looter)" or " (you're not master looter)"))
        for slot = 1, n do
            local link, q = C.LootSlot(slot)
            ns.Print("  " .. slot .. ": " .. tostring(link or "no link") .. " quality " .. tostring(q))
        end
        local found = {}
        for k, v in pairs(_G) do
            if type(k) == "string" and (k:find("^C_.*Loot") or k:find("MasterLoot") or k:find("LootList") or k:find("^LootFrame") or k:find("^GroupLoot")) then
                found[#found + 1] = k .. (type(v) == "table" and " {table}" or "")
            end
        end
        table.sort(found)
        ns.Print("Loot APIs: " .. table.concat(found, ", "))
        local th = GetLootThreshold and GetLootThreshold()
        if th then ns.Print("Loot threshold: " .. tostring(th)) end
    elseif cmd == "add" then
        -- An item already in your bags (looted before bidding was set up): /mdkp add [shift-click the item]
        local list = {}
        -- Links come colored either way ("|cffa335ee" or "|cnIQ4:"), and sometimes without the color at all.
        for link in (rest or ""):gmatch("|c[^|]*|Hitem:.-|h.-|h|r") do list[#list + 1] = { link = link, itemId = C.ItemIdFromLink(link), src = "Added by hand" } end
        if #list == 0 then for link in (rest or ""):gmatch("|Hitem:.-|h.-|h") do list[#list + 1] = { link = link, itemId = C.ItemIdFromLink(link), src = "Added by hand" } end end
        if #list == 0 then ns.Print("Shift-click the item into the command: /mdkp add [item]. You can add several at once.") return end
        for _, it in ipairs(list) do it.inBags = true end
        if A.session and not A.session.ended then A.Add(list) else A.Start(list) end
        if A.session then for _, it in ipairs(A.session.items) do if not it.slot then it.inBags = true end end end
        ns.Print("Added " .. #list .. " item" .. (#list == 1 and "" or "s") .. " to the loot master window. Start bidding on it there; the winner gets it by trade.")
    elseif cmd == "bid" then
        -- Enter a bid for someone (a voice bid, a broken keyboard): /mdkp bid Gog 15, /mdkp bid Gog pass.
        local who, amt = rest:match("^(.-)%s+(%S+)%s*$")
        local cur = A.Busy and A.Busy()
        local word = amt and amt:lower() or ""
        if word == "clear" or word == "delete" or word == "cancel" then word = "remove" end
        if not who or who == "" or not (tonumber(amt) or word == "pass" or word == "remove") then ns.Print("Like this: /mdkp bid Gog 15, /mdkp bid Gog pass, or /mdkp bid Gog remove. It goes on the item that's open.") return end
        if not cur then ns.Print("Nothing is open for bids. Start bidding on an item first.") return end
        local list = C.GroupNames()
        local key = C.FindIn(list, who)
        if not key then ns.Print("I don't see \"" .. who .. "\" in your group (or more than one name matches). /mdkp who lists who I see.") return end
        local name = list[key]
        if word == "remove" then
            local ok, was = A.RemoveBid(cur.idx, name)
            ns.Print(ok and ("Removed " .. name .. "'s " .. (was and ("bid of " .. was) or "pass") .. " on " .. (cur.link or cur.name or "the item") .. ".") or ("Couldn't remove it: " .. tostring(was)))
            return
        end
        local mine = C.Key(name) == C.Key(C.PlayerName())
        local ok, why = A.Bid(name, A.session.sid, cur.idx, amt:lower() == "pass" and "pass" or tonumber(amt), mine and "self" or "manual")
        if ok then ns.Print((amt:lower() == "pass" and (name .. " passed on ") or ("Entered " .. name .. "'s bid of " .. amt .. " on ")) .. (cur.link or cur.name or "the item") .. ".")
        else ns.Print("Couldn't enter it: " .. tostring(why)) end
    elseif cmd == "nobids" then
        local v = rest:lower()
        if v == "roll" or v == "keep" then D.db.opts.noBids = v end
        ns.Print("Items nobody bids on " .. (D.db.opts.noBids == "roll" and "get rolled off." or "stay with you for the guild to disenchant.") .. " (/mdkp nobids keep|roll)")
    elseif cmd == "lowloot" then
        local v = rest:lower()
        if v == "on" or v == "off" then D.db.opts.keepLow = (v == "on") end
        ns.Print("Items below the bidding quality " .. (D.db.opts.keepLow == false and "use the normal master loot list." or "go straight to your bags.") .. " (/mdkp lowloot on|off)")
    elseif cmd == "guildloot" or cmd == "gl" then
        local sub = rest:lower()
        if sub:match("^paid") then ns.GL.Paid(sub:gsub("^paid%s*", "")) else ns.GL.Show(sub == "all") end
    elseif cmd == "who" then
        local list, ok = C.GroupNames()
        local names = {}
        for _, v in pairs(list) do names[#names + 1] = v end
        table.sort(names)
        ns.Print("I see " .. #names .. " in your group" .. (ok and "" or " (the game hid some names)") .. ": " .. table.concat(names, ", "))
        if ns.A and ns.A.lastWhisper then ns.Print("Last whisper came from: " .. ns.A.lastWhisper) end
    elseif cmd == "group" then
        -- Labels tonight's open night right away; usually the start-of-night box asks instead.
        if ns.N.Open() and rest ~= "" then ns.N.SetGroup(rest) return end
        D.db.opts.group = rest ~= "" and rest or nil
        ns.Print(D.db.opts.group and ("Your raid nights are labeled \"" .. rest .. "\" on the site (handy when two raids run the same night). /mdkp group with nothing after it clears it.") or "Group label cleared.")
    elseif cmd == "start" then
        A.allowGroup = true
        if A.pendingItems then A.StartAnyway() else ns.Print("OK, bidding can start in this group. Open the loot window again.") end
    elseif cmd == "off" or cmd == "on" then
        D.db.opts.off = (cmd == "off")
        ns.Print(cmd == "off" and "DKP bidding is off: loot windows won't start it. /mdkp on turns it back on." or "DKP bidding is on.")
    elseif cmd == "guild" then
        if rest == "off" then D.db.opts.guildOnly = false elseif rest == "on" then D.db.opts.guildOnly = true end
        ns.Print(D.db.opts.guildOnly == false and "Bidding starts in any group without asking. /mdkp guild on to be asked when most of the group isn't in the guild." or "When less than half the group is in the guild, you'll be asked before bidding starts.")
    elseif cmd == "trades" then
        if rest == "clear" then ns.T.Clear() else ns.T.Show() end
    elseif cmd == "quality" then
        local q = ({ green = 2, blue = 3, rare = 3, purple = 4, epic = 4, orange = 5, legendary = 5 })[rest:lower()]
        if q then D.db.opts.minQuality = q end
        local names = { [2] = "green", [3] = "blue", [4] = "purple", [5] = "orange" }
        ns.Print("Bidding opens for " .. names[D.db.opts.minQuality or 4] .. " items and better." .. ((D.db.opts.minQuality or 4) < 4 and " Set it back with /mdkp quality purple before raid." or ""))
    else ns.Print("Commands: /mdkp, /mdkp import, /mdkp export, /mdkp test, /mdkp test group, /mdkp history, /mdkp balances, /mdkp show, /mdkp check, /mdkp clear, /mdkp keep, /mdkp quality, /mdkp trades, /mdkp off, /mdkp guild, /mdkp start, /mdkp night, /mdkp group, /mdkp who, /mdkp loot, /mdkp bags, /mdkp add") end
end

-- The sheet says how many DKP changes were waiting on the site when it was made. Tell officers and loot masters.
function ns.Warn(atSession)
    local s = D.db.sheet
    if not s or (s.drafts or 0) == 0 then return end
    if not (atSession or D.IsOfficer() or D.db.isLM) then return end
    ns.Print(RED_FONT_COLOR_CODE and (RED_FONT_COLOR_CODE .. "Heads up:|r ") or "Heads up: ")
    ns.Print(s.drafts .. " DKP change(s) on the site haven't been approved" .. (s.since ~= "" and (" (waiting since " .. s.since .. ")") or "") ..
        ", so balances here don't include them. Approve the sheet on the Officers page" .. (atSession and "." or " before raid."))
end

local f = CreateFrame("Frame")
f:RegisterEvent("ADDON_LOADED")
f:RegisterEvent("PLAYER_LOGIN")
f:RegisterEvent("CHAT_MSG_ADDON")
f:RegisterEvent("CHAT_MSG_WHISPER")
f:RegisterEvent("LOOT_READY")
f:RegisterEvent("ENCOUNTER_END")
f:RegisterEvent("GET_ITEM_INFO_RECEIVED")
f:RegisterEvent("TRADE_SHOW")
f:RegisterEvent("CHAT_MSG_SYSTEM")
f:RegisterEvent("GROUP_LEFT")
f:RegisterEvent("GROUP_ROSTER_UPDATE")
f:RegisterEvent("PARTY_LOOT_METHOD_CHANGED")
f:RegisterEvent("PLAYER_LOGOUT")
f:RegisterEvent("TRADE_CLOSED")
f:RegisterEvent("UI_INFO_MESSAGE")
for _, e in ipairs({ "CHAT_MSG_MONEY", "CHAT_MSG_LOOT", "MAIL_INBOX_UPDATE", "UNIT_SPELLCAST_SUCCEEDED", "BAG_UPDATE_DELAYED",
    "TRADE_PLAYER_ITEM_CHANGED", "TRADE_TARGET_ITEM_CHANGED", "TRADE_ACCEPT_UPDATE",
    "MERCHANT_SHOW", "MERCHANT_CLOSED", "GUILDBANKFRAME_OPENED", "GUILDBANKFRAME_CLOSED", "PLAYER_MONEY", "PLAYER_EQUIPMENT_CHANGED" }) do
    pcall(f.RegisterEvent, f, e)
end
f:SetScript("OnEvent", function(_, event, ...)
    local ok, err = pcall(function(...)
        if event == "ADDON_LOADED" and ... == addonName then
            D.Init(); C.RegisterPrefix()
            if ChatFrame_AddMessageEventFilter then ChatFrame_AddMessageEventFilter("CHAT_MSG_WHISPER", filter) end
        elseif event == "PLAYER_LOGIN" then
            C.RequestGuildRoster()
            C.After(8, M.Hello)
            C.After(12, function() ns.N.OnLogin(); ns.N.Check(); ns.Warn() end)
            -- Attendance reminders keep checking once a minute.
            local function tick() pcall(ns.N.Check); C.After(60, tick) end
            C.After(75, tick)
            if D.fromInbox then
                -- A new sheet arrived from the companion app: say so, and (if I'm an officer) share it.
                local s = D.db.sheet
                C.After(15, function()
                    ns.Print("Loaded the DKP sheet approved " .. ns.When(s.at) .. " from the companion app.")
                    local rank = C.MyGuildRank()
                    if rank and rank <= 1 then M.SendSheet() end
                end)
            end
        elseif event == "CHAT_MSG_ADDON" then
            M.OnMessage(...)
        elseif event == "CHAT_MSG_WHISPER" then
            local msg, sender = ...
            local lineID = select(11, ...)
            if A.OnWhisper(sender, msg) and lineID then hold[lineID] = true end
        elseif event == "CHAT_MSG_MONEY" then ns.GL.OnMoney((...))
        elseif event == "CHAT_MSG_LOOT" then ns.GL.OnLoot((...))
        elseif event == "MAIL_INBOX_UPDATE" then ns.GL.OnMail()
        elseif event == "UNIT_SPELLCAST_SUCCEEDED" then local unit, _, spellId = ...; ns.GL.OnSpell(unit, spellId)
        elseif event == "BAG_UPDATE_DELAYED" or event == "PLAYER_EQUIPMENT_CHANGED" then ns.GL.Reconcile()
        elseif event == "MERCHANT_SHOW" or event == "MERCHANT_CLOSED" then ns.GL.OnMerchant(event == "MERCHANT_SHOW")
        elseif event == "GUILDBANKFRAME_OPENED" or event == "GUILDBANKFRAME_CLOSED" then ns.GL.OnBank(event == "GUILDBANKFRAME_OPENED")
        elseif event == "PLAYER_MONEY" then ns.GL.OnMoneyChanged()
        elseif event == "LOOT_READY" then
            A.OnLootReady()
        elseif event == "ENCOUNTER_END" then local _, name, _, _, success = ...; C.NoteEncounter(name, success == 1 or success == true)
        elseif event == "GROUP_LEFT" then A.LeftGroup(); ns.N.OnLeftGroup()
        elseif event == "GROUP_ROSTER_UPDATE" or event == "PARTY_LOOT_METHOD_CHANGED" then ns.N.OnRoster()
        elseif event == "PLAYER_LOGOUT" then ns.N.OnLogout()
        elseif event == "CHAT_MSG_SYSTEM" then A.OnSystem(...)
        elseif event == "TRADE_SHOW" then ns.T.OnTradeShow(); ns.GL.OnTradeShow()
        elseif event == "TRADE_PLAYER_ITEM_CHANGED" or event == "TRADE_TARGET_ITEM_CHANGED" or event == "TRADE_ACCEPT_UPDATE" then ns.GL.OnTradeChanged()
        elseif event == "TRADE_CLOSED" then ns.T.OnTradeClosed()
        elseif event == "UI_INFO_MESSAGE" then
            if C.IsTradeDone(...) then ns.T.OnTradeDone(); ns.GL.OnTradeDone() end
        elseif event == "GET_ITEM_INFO_RECEIVED" then
            UI.Refresh()
        end
    end, ...)
    if not ok then D.LogError(err) end
end)
