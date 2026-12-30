-- Mystic Dragons Bids: the loot master's side.
--
-- Opening the loot (master loot, you're the loot master) opens bidding on every item at once.
-- Raiders bid in their popup or by whisper ("[item] 25", "pass"). Minimum bid is 1, nobody can bid more
-- than they can spend. Per item the loot master has: Last call, Award (top bid wins and pays it; a tie
-- makes the tied people rebid), Roll it off when nobody bid, and Live auction: the item is set aside
-- until the rest of the loot is done, then gets its own open, out-loud auction (everyone sees the high bid,
-- each bid has to beat it, Going once / Going twice / Sold).
-- The loot master bids like everyone else, and can't see an item's bids until they've bid or passed on it.
-- Whispers that are bids are held out of the loot master's chat until then, and shown after.
local _, ns = ...
local C, D, M = ns.C, ns.D, ns.M
local A = {}
ns.A = A

A.session = nil
A.replies = {}   -- whisper replies waiting for a click (Forever drops chat sent without one)

local TAG = "[MD Bids auto-reply] "

local function item(idx) return A.session and A.session.items[idx] end
local function linkOf(it) return it.link or it.name or ("item " .. tostring(it.itemId)) end

-- Queue a whisper reply. It goes out on the loot master's next click in the window.
local function reply(to, text)
    table.insert(A.replies, { to = to, text = TAG .. text })
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- Raid chat lines waiting for a click too (the loot list when bidding opens).
A.chat = {}
local function postLoot(list)
    if not A.session or A.session.solo or not C.InGroup() then return end
    local line, lines = "", {}
    for _, it in ipairs(list) do
        local l = it.link or linkOf(it)
        if line ~= "" and #line + #l + 1 > 230 then lines[#lines + 1] = line; line = "" end
        line = line == "" and l or (line .. " " .. l)
    end
    if line ~= "" then lines[#lines + 1] = line end
    if #lines == 0 then return end
    table.insert(A.chat, "Loot: " .. lines[1])
    for i = 2, #lines do table.insert(A.chat, lines[i]) end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- Loot is grouped in the loot master window: one group per boss, and the trash between bosses.
local function binFor(s, src)
    src = src or "Loot"
    if s.lastSrc ~= src or not s.bin then
        s.bin = (s.bin or 0) + 1
        s.bins = s.bins or {}
        s.bins[s.bin] = src == "Trash" and (s.lastBossName and ("Trash after " .. s.lastBossName) or "Trash") or src
        s.lastSrc = src
        if src ~= "Trash" and src ~= "Loot" then s.lastBossName = src end
    end
    return s.bin
end

-- Whether some item is taking bids right now (only one at a time).
function A.Busy()
    local s = A.session
    if not s or s.ended then return nil end
    for _, it in ipairs(s.items) do
        if it.state == "open" or it.state == "tie" or it.state == "roll" or it.state == "live" then return it end
    end
end

-- Open bidding on one item. From a click (it posts to raid chat).
function A.OpenItem(idx)
    local s = A.session
    local it = s and not s.ended and s.items[idx]
    if not it or it.state ~= "queued" then return end
    local busy = A.Busy()
    if busy then ns.Print("Finish " .. linkOf(busy) .. " first: one item at a time.") return end
    it.state, it.openedAt = "open", C.Now()
    local one = { [idx] = it }
    if not s.solo then M.Send("O:" .. s.sid .. ":" .. idx .. "=" .. tostring(it.itemId or 0), C.GroupChannel() or "WHISPER", C.PlayerName()) end
    if ns.B then ns.B.Open(C.PlayerName(), s.sid, one, true) end
    if s.test and s.solo and A.FakeBids then A.FakeBids(idx) end
    if not s.test and not s.solo and C.InGroup() then
        local word = ((it.name or (it.link and it.link:match("%[(.-)%]")) or "item"):match("(%S+)%s*$") or "item"):lower()
        table.insert(A.chat, "Bidding open: " .. (it.link or linkOf(it)) .. ". Bid in the popup, or whisper me \"" .. word .. " 15\" or \"pass\".")
    end
    A.Flush()
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- After an item is given out, open the next one waiting. From a click.
function A.OpenNext()
    local s = A.session
    if not s or s.ended or A.Busy() then return end
    for _, it in ipairs(s.items) do if it.state == "queued" then return A.OpenItem(it.idx) end end
end

-- Send what's waiting. Call only from a click. Sends at most 8 whispers at once to stay under the whisper limit.
function A.Flush()
    while #A.chat > 0 do C.SendChat(table.remove(A.chat, 1), C.GroupChannel()) end
    local n = 0
    while #A.replies > 0 and n < 8 do
        local r = table.remove(A.replies, 1)
        C.SendChat(r.text, "WHISPER", r.to)
        n = n + 1
    end
    return n
end

-- Announce to the raid. Only from a click.
local function announce(text) C.SendChat(text, "RAID_WARNING") end

local function newId() return tostring(C.Now() % 100000) .. tostring(math.random(10, 99)) end

-- items: list of { itemId, link?, slot? }
function A.Start(items, opts)
    opts = opts or {}
    if A.session and not A.session.ended then return false, "Bidding is already open. End it first." end
    local s = { sid = newId(), items = {}, test = opts.test, solo = opts.solo, started = C.Now() }
    for i, it in ipairs(items) do
        local name, link = C.ItemInfo(it.link or it.itemId)
        s.items[i] = { idx = i, itemId = it.itemId or C.ItemIdFromLink(it.link), link = it.link or link, name = name, slot = it.slot,
                       src = it.src or "Loot", bids = {}, passes = {}, held = {}, state = "queued" }
        s.items[i].bin = binFor(s, it.src)
    end
    -- Items wait in the loot master window; Start bidding opens them for the raid one at a time.
    A.session = s
    if not opts.test then D.db.isLM = true; if ns.Warn then ns.Warn(true) end end
    A.TakeToBags(s.items)
    if not opts.test then postLoot(s.items) end
    if ns.UI then ns.UI.ShowLM() end
    return true
end

-- The loot master takes bid items into their own bags as bidding opens (unless /mdkp bags off), so loot
-- from several corpses can be up at once and winners get theirs by trade. Items the game won't hand over
-- stay on the corpse and are given out from the loot window as before.
function A.TakeToBags(list)
    local s = A.session
    if not s or s.test or s.solo or D.db.opts.bags == false then return end
    local me, took = C.PlayerName(), 0
    for i = #list, 1, -1 do
        local it = list[i]
        if it.slot and C.LootSlot(it.slot) == it.link and C.GiveLoot(it.slot, me) then it.slot, it.inBags = nil, true; took = took + 1 end
    end
    if took > 0 then ns.Print("Took " .. took .. " item" .. (took == 1 and "" or "s") .. " into your bags for bidding. Winners get them by trade.") end
end

-- More loot (another corpse) while bidding is open: add it to the same bidding.
function A.Add(items)
    local s = A.session
    if not s or s.ended then return A.Start(items) end
    local added = {}
    for _, it in ipairs(items) do
        local i = #s.items + 1
        local name, link = C.ItemInfo(it.link or it.itemId)
        s.items[i] = { idx = i, itemId = it.itemId or C.ItemIdFromLink(it.link), link = it.link or link, name = name, slot = it.slot,
                       src = it.src or "Loot", bids = {}, passes = {}, held = {}, state = "queued" }
        s.items[i].bin = binFor(s, it.src)
        added[#added + 1] = s.items[i]
    end
    A.TakeToBags(added)
    if not s.test then postLoot(added) end
    if ns.UI then ns.UI.ShowLM() end
    return true
end

-- Loot window opened. If I'm the loot master, open bidding on everything at or above the quality setting.
-- Yes to the not-a-guild-group question: start, and don't ask again until I leave this group.
function A.StartAnyway()
    A.allowGroup = true
    local items = A.pendingItems
    A.pendingItems = nil
    if items and #items > 0 and not (A.session and not A.session.ended) then A.Start(items)
    else A.OnLootReady() end
end
function A.LeftGroup() A.allowGroup, A.askedGroup, A.pendingItems = nil, nil, nil end
-- Master loot items that aren't going up for bids (greens, or blues under the bid quality) go straight
-- into the loot master's bags instead of making them pick a name from the list.
function A.TakeLowLoot()
    if D.db.opts.bags == false or D.db.opts.keepLow == false then return end
    local me, took = C.PlayerName(), {}
    for slot = C.NumLootItems(), 1, -1 do
        local link, quality = C.LootSlot(slot)
        if link and quality and quality >= 2 and quality < (D.db.opts.minQuality or 4) and C.GiveLoot(slot, me) then took[#took + 1] = link end
    end
    if #took > 0 then ns.Print("Looted " .. table.concat(took, ", ") .. " to your bags (below the bidding quality).") end
end

function A.OnLootReady()
    if not C.IsMasterLooter() or not C.InGroup() then return end
    A.TakeLowLoot()
    if D.db.opts.off then return end
    -- Mostly not guildies (a pug, or a raid with lots of guests): ask before starting, once per group.
    if D.db.opts.guildOnly ~= false and not A.allowGroup and C.GuildShare() < 0.5 then
        A.pendingItems = nil
        local items = {}
        for slot = 1, C.NumLootItems() do
            local link, quality = C.LootSlot(slot)
            if link and (quality or 0) >= (D.db.opts.minQuality or 4) then items[#items + 1] = { link = link, itemId = C.ItemIdFromLink(link), slot = slot } end
        end
        if #items == 0 or A.askedGroup then return end
        A.askedGroup, A.pendingItems = true, items
        if not C.AskYesNo("Less than half this group is in the guild. Start DKP bidding anyway?", "Start bidding", "Not now", A.StartAnyway) then
            ns.Print("Less than half this group is in the guild, so DKP bidding didn't start. Type /mdkp start to start it anyway.")
        end
        return
    end
    local items, seen, src = {}, {}, C.LootSource()
    for slot = 1, C.NumLootItems() do
        local link, quality = C.LootSlot(slot)
        if link and (quality or 0) >= (D.db.opts.minQuality or 4) then
            items[#items + 1] = { link = link, itemId = C.ItemIdFromLink(link), slot = slot, src = src }
            seen[#seen + 1] = link
        end
    end
    if #items == 0 then return end
    -- Same loot window reopened: keep the session, just refresh which slot each item is in.
    if A.session and not A.session.ended then
        for _, it in ipairs(A.session.items) do
            for _, new in ipairs(items) do if new.link == it.link and not new.taken then it.slot = new.slot; new.taken = true; break end end
        end
        local fresh = 0
        for _, new in ipairs(items) do if not new.taken then fresh = fresh + 1 end end
        if fresh == 0 then return end
        -- New loot (the next boss or trash): it joins the same list, which stays open all night.
        local more = {}
        for _, new in ipairs(items) do if not new.taken then more[#more + 1] = new end end
        return A.Add(more)
    end
    if ns.N then ns.N.Check(true) end
    A.Start(items)
end

local function inGroup(name)
    if A.session and (A.session.test or A.session.solo) then return true end
    local list, ok = C.GroupNames()
    return (not ok) or C.FindIn(list, name) ~= nil
end

-- Roll-offs: while an item is being rolled for, the addon reads /roll results from chat, shows them in the
-- loot master window (and fills in the leader), and saves them with the item. Only rolls of 1-100 count, only a
-- person's first roll, and in a tie roll-off only the tied people's rolls.
local function startRoll(it)
    it.state, it.rolls = "roll", {}
    A.rollIdx = it.idx
end
local rollPattern
local function rollPat()
    if rollPattern then return rollPattern end
    local fmt = RANDOM_ROLL_RESULT or "%s rolls %d (%d-%d)"
    fmt = fmt:gsub("([%(%)%.%+%-%*%?%[%]%^%$])", "%%%1"):gsub("%%s", "(.+)"):gsub("%%d", "(%%d+)")
    rollPattern = "^" .. fmt .. "$"
    return rollPattern
end
function A.OnSystem(msg)
    local s = A.session
    if not (s and A.rollIdx and type(msg) == "string") or C.IsSecret(msg) then return end
    local it = s.items[A.rollIdx]
    if not it or it.state ~= "roll" then return end
    local name, roll, low, high = msg:match(rollPat())
    roll, low, high = tonumber(roll), tonumber(low), tonumber(high)
    if not (name and roll) or low ~= 1 or high ~= 100 then return end
    name = C.Norm(name)
    local key = C.Key(name)
    if it.tiedNames and #it.tiedNames > 0 then
        local ok = false
        for _, t in ipairs(it.tiedNames) do if C.Key(t) == key or (C.Key(t) or ""):match("^(%S+)") == key then ok = true; name = t end end
        if not ok then return end
        key = C.Key(name)
    end
    it.rolls = it.rolls or {}
    if it.rolls[key] then return end -- first roll only
    it.rolls[key] = { name = name, roll = roll }
    local person = D.PersonOf(name) or key
    it.trail = it.trail or {}
    local t = it.trail[person] or { name = name }
    t.roll = roll; it.trail[person] = t
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end
-- Rolls so far, highest first: { {name, roll}, ... }
function A.Rolls(idx)
    local it = A.session and A.session.items[idx]
    local out = {}
    for _, r in pairs((it and it.rolls) or {}) do out[#out + 1] = r end
    table.sort(out, function(a, b) return a.roll > b.roll end)
    return out
end

-- Every bid and pass on an item, kept even when a tie clears the bids, so the site has a record of who bid what.
local function note(it, person, name, amount)
    it.trail = it.trail or {}
    local cur = it.trail[person]
    if amount == "pass" then if not cur then it.trail[person] = { name = name, pass = true } end return end
    if not cur or cur.pass or amount > (cur.amount or 0) then it.trail[person] = { name = name, amount = amount } end
end
local function trailText(it)
    local list = {}
    for _, b in pairs(it.trail or {}) do list[#list + 1] = b end
    table.sort(list, function(a, b) if a.pass ~= b.pass then return not a.pass end return (a.amount or 0) > (b.amount or 0) end)
    local out = {}
    for _, b in ipairs(list) do
        local v = b.pass and "pass" or (b.amount and tostring(b.amount) or "")
        if b.roll then v = (v == "pass" and "" or v) .. "r" .. b.roll end
        out[#out + 1] = (C.Norm(b.name) or "?"):gsub("[/:=;#,|]", " ") .. ":" .. v
    end
    return table.concat(out, "/")
end

-- A bid or pass from anyone (addon popup, whisper, or the loot master's own popup).
-- amount = number, or "pass". via = "addon" | "whisper" | "self". Returns ok, message.
function A.Bid(sender, sid, idx, amount, via)
    local s = A.session
    local it = item(idx)
    local function no(why)
        if via == "test" or via == "manual" then return false, why end
        if via == "addon" then M.Send("NO:" .. tostring(sid) .. ":" .. tostring(idx) .. ":" .. why, "WHISPER", sender)
        elseif via == "whisper" then reply(sender, why) end
        return false, why
    end
    if not s or s.ended or (sid and sid ~= s.sid) or not it then return no("Bidding isn't open on that.") end
    if it.state == "done" then return no((it.link and it.link or "That item") .. " is already awarded.") end
    if it.state == "queued" then return no(linkOf(it) .. " isn't open for bids yet. It opens after the current item.") end
    if it.state == "later" then return no(linkOf(it) .. " is saved for a live auction after the rest of the loot.") end
    if it.state == "roll" then return no(linkOf(it) .. " is being rolled off.") end
    if not inGroup(sender) then return no("You need to be in the raid to bid.") end
    local person = D.PersonOf(sender)
    if it.state == "tie" and not it.tied[person] then return no("Only the tied bidders can bid on " .. linkOf(it) .. " right now.") end
    if it.state == "live" then
        amount = tonumber(amount)
        local high = it.high and it.high.amount or 0
        if amount == nil or amount ~= math.floor(amount) then return no("Bid a whole number, like 15.") end
        if amount <= high then return no("The high bid is " .. high .. ". Bid more than that.") end
        if amount < 1 then return no("The minimum bid is 1.") end
        local can, why = D.Spendable(sender)
        if via == "test" or (via == "manual" and A.session.test) then can, why = 100, nil end
        if why then return no(why) end
        if amount > can then return no(C.Norm(sender) .. " only has " .. can .. " DKP to spend.") end
        it.high = { person = person, name = C.Norm(sender), amount = amount, voice = via == "manual" }
        note(it, person, C.Norm(sender), amount)
        table.insert(it.history, 1, it.high)
        it.going = 0
        local msg = "LH:" .. s.sid .. ":" .. idx .. ":" .. amount .. ":" .. it.high.name
        M.Send(msg, C.GroupChannel())
        if ns.B then ns.B.OnMessage(C.PlayerName(), "LH", msg) end
        if via == "whisper" then reply(sender, "You're the high bid on " .. linkOf(it) .. " at " .. amount .. ".") end
        if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
        return true
    end
    if amount == "pass" then
        it.bids[person], it.passes[person] = nil, sender
        note(it, person, C.Norm(sender), "pass")
        if via == "addon" then M.Send("OK:" .. s.sid .. ":" .. idx .. ":pass", "WHISPER", sender)
        elseif via == "whisper" then reply(sender, "Passed on " .. linkOf(it) .. ".") end
    else
        amount = tonumber(amount)
        if not amount or amount ~= math.floor(amount) then return no("Bid a whole number, like 15.") end
        if amount < 1 then return no("The minimum bid is 1. Say pass if you don't want it.") end
        if it.state == "tie" and amount < it.tieAt then return no("Rebid at least " .. it.tieAt .. ".") end
        local can, why = D.Spendable(sender)
        if via == "test" then can, why = 100, nil end
        if why then return no(why) end
        if amount > can then return no("You only have " .. can .. " DKP to spend.") end
        it.passes[person] = nil
        it.bids[person] = { name = C.Norm(sender), amount = amount, at = C.Now(), via = via }
        note(it, person, C.Norm(sender), amount)
        if via == "addon" then M.Send("OK:" .. s.sid .. ":" .. idx .. ":" .. amount, "WHISPER", sender)
        elseif via == "whisper" then reply(sender, "Got your bid of " .. amount .. " on " .. linkOf(it) .. ". You have " .. can .. " to spend.") end
    end
    if via == "self" then A.Decided(idx) end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
    return true
end

-- Take someone's bid (or pass) off an item: /mdkp bid Gog remove.
function A.RemoveBid(idx, name)
    local it = item(idx)
    if not it then return false, "That item isn't up." end
    local person = D.PersonOf(name) or C.Key(name)
    local had = it.bids[person] or it.passes[person]
    if not had then return false, C.Norm(name) .. " has no bid on " .. linkOf(it) .. "." end
    local was = it.bids[person] and it.bids[person].amount
    it.bids[person], it.passes[person] = nil, nil
    if it.trail then it.trail[person] = nil end
    if was and not A.session.test then reply(name, "Your bid of " .. was .. " on " .. linkOf(it) .. " was removed by the loot master. Whisper a new one if you still want it.") end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
    return true, was
end

-- The loot master has bid or passed on an item: show its bids, and the held whispers in chat.
function A.Decided(idx)
    local it = item(idx)
    if not it or it.lmDecided then return end
    it.lmDecided = true
    for _, w in ipairs(it.held) do ns.EchoWhisper(w.sender, w.text) end
    it.held = {}
end

function A.OnAddonBid(sender, msg)
    if not (A.session and C.PlayerName() and A.IsMine()) then return end
    local kind, sid, idx, amt = msg:match("^(%u):([^:]+):(%d+):?(.*)$")
    if kind == "P" then A.Bid(sender, sid, tonumber(idx), "pass", "addon")
    elseif kind == "B" then A.Bid(sender, sid, tonumber(idx), tonumber(amt), "addon") end
end
function A.IsMine() return A.session ~= nil and not A.session.ended end

-- Which open item a whisper means: an item link in it, or the only open item.
-- The item's name in lower case, from its info or its link text.
local function lowerName(it)
    local n = it.name or (it.link and it.link:match("%[(.-)%]")) or ""
    return n:lower()
end

-- Items still up for bids whose name matches what someone typed ("crossbow", "barbaric cross"):
-- every word they typed has to be in the name.
local function byName(phrase)
    local words = {}
    for w in phrase:gmatch("%S+") do words[#words + 1] = w end
    if #words == 0 then return {} end
    local hits = {}
    for _, it in ipairs(A.session.items) do
        if it.state ~= "done" and it.state ~= "queued" then
            local name, all = lowerName(it), true
            for _, w in ipairs(words) do if not name:find(w, 1, true) then all = false; break end end
            if all then hits[#hits + 1] = it end
        end
    end
    return hits
end

local function whichItem(text, phrase)
    local s = A.session
    local id = C.ItemIdFromLink(text)
    if not id and phrase then
        local hits = byName(phrase)
        if #hits == 1 then return hits[1] end
        if #hits > 1 then
            local names = {}
            for _, it in ipairs(hits) do names[#names + 1] = linkOf(it) end
            return nil, "Which one? " .. table.concat(names, " or ") .. ". Whisper a bit more of the name with your bid, or the item link."
        end
    end
    local open = {}
    for _, it in ipairs(s.items) do if it.state == "live" then if not id or it.itemId == id then return it end end end
    for _, it in ipairs(s.items) do if it.state == "open" or it.state == "tie" then open[#open + 1] = it end end
    if id then for _, it in ipairs(open) do if it.itemId == id then return it end end return nil, "That item isn't up for bids." end
    if #open == 1 then return open[1] end
    if #open == 0 then return nil, "Nothing is open for bids right now. Bidding opens one item at a time." end
    return nil, "Several items are up. Whisper the item name or link with your bid, like \"crossbow 15\"."
end

-- A whisper to the loot master. Returns true if it was a bid (so the chat filter can hold it).
function A.OnWhisper(sender, text)
    if not C.IsSecret(sender) and type(sender) == "string" then A.lastWhisper = sender end
    if not A.IsMine() or C.IsSecret(sender, text) or type(text) ~= "string" then return false end
    if text:find(TAG, 1, true) then return false end
    local stripped = text:gsub("|c[^|]*|H.-|h.-|h|r", ""):lower()
    -- "dkp" or "balance": tell them what they can spend.
    if stripped:match("^%s*dkp%s*%?*%s*$") or stripped:match("^%s*balance%s*%?*%s*$") or stripped:match("^%s*my dkp%s*%?*%s*$") or stripped:match("how much dkp") then
        if not inGroup(sender) then return false end
        local can, why = D.Spendable(sender)
        reply(sender, why or ("You have " .. can .. " DKP to spend."))
        return true
    end
    -- Whole numbers only: 15.5 counts as 15, and they're told.
    local decimal = stripped:match("%d%.%d") ~= nil
    local amount = stripped:match("^%s*(%d+)%.?%d*%s*$") or stripped:match("^%s*bid%s+(%d+)%.?%d*%s*$")
    local pass = stripped:match("^%s*pass%s*$")
    local hasLink = C.ItemIdFromLink(text) ~= nil
    if hasLink and not amount and not pass then amount = stripped:match("(%d+)%.?%d*%s*$"); pass = stripped:match("pass") end
    -- An item name instead of a link: "crossbow 15", "barbaric crossbow pass", "15 crossbow", "pass on crossbow".
    local phrase
    if not hasLink and not amount and not pass and A.session and not A.session.ended then
        local words, num, isPass = stripped:gsub("[%p]", " "), nil, false
        local rest = words:gsub("%f[%w]bid%f[%W]", " "):gsub("%f[%w]on%f[%W]", " "):gsub("%f[%w]for%f[%W]", " "):gsub("%f[%w]dkp%f[%W]", " "):gsub("%f[%w]the%f[%W]", " "):gsub("%f[%w]i%f[%W]", " ")
        rest = rest:gsub("%f[%w]pass%f[%W]", function() isPass = true; return " " end)
        rest = rest:gsub("%f[%d]%d+%f[%D]", function(d) if not num then num = d end; return " " end)
        rest = rest:gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
        local nums = 0
        for _ in stripped:gmatch("%d+") do nums = nums + 1 end
        local nwords = 0
        for _ in rest:gmatch("%S+") do nwords = nwords + 1 end
        local busy = A.Busy()
        local othersNamed = false
        if rest ~= "" and #byName(rest) == 0 then
            for _, it in ipairs(A.session.items) do
                if it ~= busy then
                    local name, all = lowerName(it), true
                    for w in rest:gmatch("%S+") do if not name:find(w, 1, true) then all = false; break end end
                    if all then othersNamed = true; break end
                end
            end
        end
        -- Only treat it as a bid when it names an item that's up; otherwise it's just a whisper.
        if (num or isPass) and rest ~= "" and #byName(rest) > 0 then
            phrase = rest
            if isPass then pass = "pass" else amount = num end
        elseif busy and (busy.state == "open" or busy.state == "tie" or busy.state == "live") and not othersNamed
            and ((num and nums == 1 and not isPass) or (isPass and not num)) and nwords <= 6 and not stripped:find("?", 1, true) then
            -- One item up at a time, so a short whisper with one number ("bracers 5", "5 pls", "gimme 12") is a bid on it.
            if isPass then pass = "pass" else amount = num end
        elseif (num or isPass) and rest ~= "" then
            -- Looks like a bid ("cuffs 5") on something that isn't open: say so, rather than leave them waiting.
            local other
            for _, it in ipairs(A.session.items) do
                local name, all = lowerName(it), true
                for w in rest:gmatch("%S+") do if not name:find(w, 1, true) then all = false; break end end
                if all then other = it; break end
            end
            local cur = A.Busy and A.Busy()
            local now = cur and (" Bidding is open on " .. linkOf(cur) .. ".") or ""
            if other and other.state == "done" then reply(sender, linkOf(other) .. " is already given out." .. now)
            elseif other then reply(sender, linkOf(other) .. " isn't open for bids yet." .. now)
            elseif stripped:match("^%s*[%a%s']+%s+%d+%s*$") or stripped:match("^%s*[%a%s']+%s+pass%s*$") or stripped:match("^%s*%d+%s+[%a%s']+$") then
                local n = 0; for _ in rest:gmatch("%S+") do n = n + 1 end
                if n <= 4 then reply(sender, "That item isn't up for bids." .. now) end
            end
            return false
        end
    end
    if not amount and not pass then return false end
    local it, why = whichItem(text, phrase)
    if not it then reply(sender, why); return false end
    if decimal and not pass then reply(sender, "Bids are whole numbers, so that counts as " .. amount .. ".") end
    A.Bid(sender, A.session.sid, it.idx, pass and "pass" or tonumber(amount), "whisper")
    if not it.lmDecided then table.insert(it.held, { sender = sender, text = text }); return true end
    return false
end

-- Ranked bids for an item: highest first, then whoever bid first.
function A.Ranked(idx)
    local it, out = item(idx), {}
    if not it then return out end
    for person, b in pairs(it.bids) do out[#out + 1] = { person = person, name = b.name, amount = b.amount, at = b.at } end
    table.sort(out, function(a, b) if a.amount ~= b.amount then return a.amount > b.amount end return a.at < b.at end)
    return out
end

-- Last call: raid warning now, the window counts down. From a click.
function A.LastCall(idx)
    local it = item(idx); if not it or it.state == "done" then return end
    local sec = D.db.opts.lastCall or 30
    it.lcEnd = C.Now() + sec
    A.Flush()
    announce("Last call on " .. linkOf(it) .. ": " .. sec .. " seconds to bid or pass.")
    local msg = "LC:" .. A.session.sid .. ":" .. idx .. ":" .. sec
    M.Send(msg, C.GroupChannel())
    if ns.B then ns.B.OnMessage(C.PlayerName(), "LC", msg) end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

local function give(it, winner)
    if A.session.test then return true end
    if C.Key(winner) == C.Key(C.PlayerName()) and not it.slot then return true end
    local ok, why = false, nil
    if it.slot and C.LootSlot(it.slot) ~= it.link then
        it.slot = nil
        for slot = 1, C.NumLootItems() do if C.LootSlot(slot) == it.link then it.slot = slot; break end end
        if not it.slot then why = "its loot window isn't open. Loot it to yourself (Master Looter on the item), then trade it" end
    end
    if it.slot then ok, why = C.GiveLoot(it.slot, winner) end
    if not ok then
        if why then ns.Print("Couldn't hand over " .. linkOf(it) .. ": " .. why) end
        if ns.T then ns.T.Add(it.itemId, linkOf(it), winner) end
    end
    return ok
end

-- After someone wins, their bids on other items may now be more than they have left. Drop those and tell them.
local function dropOverBids(winner)
    local person = D.PersonOf(winner)
    local left = (D.Spendable(winner))
    for _, other in ipairs(A.session.items) do
        local b = other.bids[person]
        if b and (other.state == "open" or other.state == "tie") and b.amount > left then
            other.bids[person] = nil
            local why = "Your bid of " .. b.amount .. " was dropped: you have " .. left .. " left after your win."
            if b.via == "addon" then M.Send("NO:" .. A.session.sid .. ":" .. other.idx .. ":" .. why, "WHISPER", b.name)
            elseif b.via == "whisper" then reply(b.name, "Your bid of " .. b.amount .. " on " .. linkOf(other) .. " was dropped: you have " .. left .. " left after your win.")
            elseif b.via == "self" and ns.B then ns.B.OnMessage(C.PlayerName(), "NO", "NO:" .. A.session.sid .. ":" .. other.idx .. ":" .. why) end
        end
    end
end

local function finish(it, winner, price, kind)
    it.state, it.winner, it.price = "done", winner, price
    if winner ~= "-" then
        give(it, winner)
        local r = D.AddResult({ itemId = it.itemId, itemName = it.name or linkOf(it), winner = winner, price = price, kind = kind, test = A.session.test, bids = trailText(it) })
        it.result = r
        M.ShareAward(r)
        dropOverBids(winner)
    end
    M.Send("W:" .. A.session.sid .. ":" .. it.idx .. ":" .. winner .. ":" .. price, C.GroupChannel())
    if ns.B then ns.B.Won(it.idx, winner, price) end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- Nobody bid: the guild keeps it (the loot master disenchants it), unless /mdkp nobids roll says roll it off.
local function noBids(it)
    if D.db.opts.noBids == "roll" then
        announce("No bids on " .. linkOf(it) .. ". Roll it off!")
        startRoll(it)
        if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
        return "roll"
    end
    announce("No bids on " .. linkOf(it) .. ". The guild keeps it to disenchant.")
    if it.slot then give(it, C.PlayerName()) end
    finish(it, "-", 0, "kept")
    return "kept"
end

-- Award to the top bid. A tie at the top makes the tied people rebid. From a click.
function A.Award(idx)
    local it = item(idx); if not it or it.state == "done" then return end
    A.Flush()
    local ranked = A.Ranked(idx)
    -- Someone may have spent DKP on another item since bidding: drop bids they can no longer pay.
    local fixed = {}
    for _, r in ipairs(ranked) do
        if (D.Spendable(r.name)) >= r.amount then fixed[#fixed + 1] = r
        else it.bids[r.person] = nil; reply(r.name, "Your bid of " .. r.amount .. " on " .. linkOf(it) .. " was dropped: you don't have that much left.") end
    end
    ranked = fixed
    if #ranked == 0 and it.state == "tie" then
        -- The tied people didn't rebid: they roll for it.
        announce("No rebids on " .. linkOf(it) .. ". " .. table.concat(it.tiedNames, " and ") .. ": roll for it!")
        startRoll(it)
        if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
        return "roll"
    end
    if #ranked == 0 then return noBids(it) end
    local top = ranked[1].amount
    local tied = {}
    for _, r in ipairs(ranked) do if r.amount == top then tied[#tied + 1] = r end end
    if #tied > 1 then
        -- Everyone tied bid all they have: nobody can go higher, so they roll for it right away.
        local allMax = true
        for _, r in ipairs(tied) do if (D.Spendable(r.name)) > top then allMax = false end end
        if allMax then
            local names = {}
            for _, r in ipairs(tied) do names[#names + 1] = r.name end
            it.tiedNames, it.bids = names, {}
            announce("Tie on " .. linkOf(it) .. " at " .. top .. ", and that's everything " .. table.concat(names, " and ") .. " have. Roll for it!")
            startRoll(it)
            if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
            return "roll"
        end
        -- Forced rebid: everyone's bids are cleared, and only the tied people can bid again.
        local viaWhisper = {}
        for _, r in ipairs(tied) do local b = it.bids[r.person]; if b and b.via == "whisper" then viaWhisper[#viaWhisper + 1] = r.name end end
        it.state, it.tieAt, it.tied, it.lcEnd, it.bids, it.passes = "tie", top, {}, nil, {}, {}
        local names = {}
        for _, r in ipairs(tied) do it.tied[r.person] = true; names[#names + 1] = r.name end
        it.tiedNames = names
        if A.session.test and A.session.solo then
            -- Practice: the fake bidders rebid a couple of seconds later.
            C.After(2, function()
                for _, n in ipairs(names) do
                    if not C.Key(n) or C.Key(n) ~= C.Key(C.PlayerName()) then A.Bid(n, A.session.sid, idx, top + math.random(0, 6), "test") end
                end
            end)
        end
        announce("Tie on " .. linkOf(it) .. " at " .. top .. " between " .. table.concat(names, " and ") .. ". Rebid, at least " .. top .. ".")
        local msg = "RB:" .. A.session.sid .. ":" .. idx .. ":" .. table.concat(names, "/")
        M.Send(msg, C.GroupChannel())
        if ns.B then ns.B.OnMessage(C.PlayerName(), "RB", msg) end
        for _, n in ipairs(viaWhisper) do
            reply(n, "Tie on " .. linkOf(it) .. " at " .. top .. ". Whisper me a new bid, " .. top .. " or more.")
        end
        A.Flush()
        if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
        return "tie"
    end
    local w = ranked[1]
    announce(w.name .. " wins " .. linkOf(it) .. " for " .. w.amount .. " DKP.")
    finish(it, w.name, w.amount, "bid")
    return "won"
end

-- Nobody bid: roll it off. From a click.
function A.RollOff(idx)
    local it = item(idx); if not it or it.state == "done" then return end
    A.Flush()
    announce("No bids on " .. linkOf(it) .. ". Roll it off!")
    startRoll(it)
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
    return "roll"
end

-- Award by hand: a live auction in voice, a roll, or a fix. Price can be 0. From a click.
function A.ManualAward(idx, name, price, kind)
    local it = item(idx); if not it then return false, "Pick an item." end
    if it.state == "done" then return false, "That item is already given out. Undo it first." end
    name, price = C.Norm(name), tonumber(price) or 0
    if not name then return false, "Type who gets it." end
    if price < 0 or price ~= math.floor(price) then return false, "Price is a whole number, 0 or more." end
    if price > 0 then
        local can, why = D.Spendable(name)
        if why then return false, why end
        if price > can then return false, name .. " only has " .. can .. " DKP to spend." end
    end
    A.Flush()
    announce(name .. " gets " .. linkOf(it) .. (price > 0 and (" for " .. price .. " DKP.") or "."))
    finish(it, name, price, kind or (it.state == "roll" and "roll" or "live"))
    return true
end

-- Take back an award made by mistake (the DKP goes back; the item has to be traded back by hand).
function A.Undo(idx)
    local it = item(idx); if not it or it.state ~= "done" then return end
    if it.result then it.result.undone = true; D.RefreshExport(); M.ShareUndo(it.result) end
    it.state, it.winner, it.price, it.result = "open", nil, nil, nil
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- Set an item aside for a live auction after the rest of the loot. Bids on it are dropped.
function A.SaveForLive(idx)
    local it = item(idx); if not it or it.state == "done" then return end
    it.passedBefore = it.passes   -- people who passed on it don't show up in the live auction's list
    it.state, it.bids, it.passes, it.lcEnd, it.held = "later", {}, {}, nil, {}
    local msg = "LL:" .. A.session.sid .. ":" .. idx
    M.Send(msg, C.GroupChannel())
    if ns.B then ns.B.OnMessage(C.PlayerName(), "LL", msg) end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- Start the live auction for one item. From a click.
function A.StartLive(idx)
    local it = item(idx); if not it or it.state == "done" then return end
    for _, other in ipairs(A.session.items) do if other.state == "live" and other ~= it then return false, "Finish the other live auction first." end end
    A.Flush()
    it.state, it.high, it.history, it.going, it.lmDecided = "live", nil, {}, 0, true
    announce("Live auction: " .. linkOf(it) .. "! Bid in the bid window or whisper me a number. Highest bid wins.")
    local msg = "LV:" .. A.session.sid .. ":" .. idx
    M.Send(msg, C.GroupChannel())
    if ns.B then ns.B.OnMessage(C.PlayerName(), "LV", msg) end
    if ns.UI then ns.UI.ShowLive(idx) end
    return true
end

-- Who the loot master can enter a voice bid for: everyone in the group (or the fake bidders in a
-- solo test), minus anyone who passed on the item before it was set aside.
function A.LiveBidders(idx)
    local it = item(idx); if not it then return {} end
    local names = {}
    if A.session.solo then
        names = { C.PlayerName(), "Test Bidder", "Pretend Raider", "Fake Mage" }
    else
        for _, n in pairs((C.GroupNames())) do names[#names + 1] = n end
    end
    local out = {}
    for _, n in ipairs(names) do
        local p = D.PersonOf(n)
        if not (it.passedBefore and it.passedBefore[p]) then out[#out + 1] = n end
    end
    table.sort(out)
    return out
end

-- Going once, going twice. From a click.
function A.Going(idx)
    local it = item(idx); if not it or it.state ~= "live" then return end
    A.Flush()
    if not it.high then announce("Live auction: " .. linkOf(it) .. ". No bids yet!") return end
    it.going = (it.going or 0) + 1
    announce((it.going == 1 and "Going once: " or "Going twice: ") .. linkOf(it) .. " at " .. it.high.amount .. " to " .. it.high.name .. ".")
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- Sold to the high bid (or rolled off when nobody bid). From a click.
function A.Sold(idx)
    local it = item(idx); if not it or it.state ~= "live" then return end
    A.Flush()
    if not it.high then return noBids(it) end
    -- The high bidder might have spent DKP on another item meanwhile.
    if (D.Spendable(it.high.name)) < it.high.amount and not A.session.test then
        return false, it.high.name .. " doesn't have " .. it.high.amount .. " anymore."
    end
    announce("Sold! " .. it.high.name .. " wins " .. linkOf(it) .. " for " .. it.high.amount .. " DKP.")
    finish(it, it.high.name, it.high.amount, "live")
    return "won"
end

function A.End()
    if not A.session then return end
    A.Flush()
    A.session.ended = true
    -- Test awards come back off: they were only practice.
    if A.session.test then
        local kept = {}
        for _, r in ipairs(D.db.results) do if not r.test then kept[#kept + 1] = r end end
        D.db.results = kept
        D.RefreshExport()
    end
    if not A.session.solo then M.Send("X:" .. A.session.sid, C.GroupChannel()) end
    if ns.B then ns.B.Close(A.session.sid) end
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end
