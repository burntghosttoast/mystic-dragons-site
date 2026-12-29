-- Attendance: the loot master takes a snapshot of who's in the raid at the start and the end of the night.
-- Both go to the site with the loot results, as a draft raid night. Bench is added on the site.
--
-- So it isn't forgotten:
--   * Start: when you're master looter in a guild raid, a box asks "Take attendance?" (again 15 minutes
--     after "Later"), and again the first time loot opens if the night hasn't been started.
--   * End: a box asks at the raid's scheduled end (from the event on the site; 2 hours in if there isn't one),
--     and again every 15 minutes after "Still going". If you leave the raid or log out
--     with the night still open, the addon ends it for you with the last raid list it saw, and marks how it ended.
--     Log back in to the same raid soon after and it offers to pick the night back up.
--
-- Recovery: when the night starts and ends, everyone's addon in the raid notes it (just "I was there").
-- If the loot master loses their data (a crash before WoW saved it), on login their addon asks the guild,
-- and raiders' addons send back tonight's awards and who was there.
local _, ns = ...
local C, D = ns.C, ns.D
local N = {}
ns.N = N

local START_SNOOZE, END_SNOOZE, FALLBACK = 15 * 60, 15 * 60, 2 * 3600

-- When tonight's raid is scheduled to end: the raid event on the site that this night started during
-- (or up to 3 hours before). Without one, 2 hours after the start.
function N.EndsAt(n)
    for _, r in ipairs((D.db.sheet and D.db.sheet.raids) or {}) do
        if n.startAt >= r[1] - 3 * 3600 and n.startAt < r[2] then return r[2] end
    end
    return n.startAt + FALLBACK
end

local function groupList()
    local out = {}
    for _, name in pairs((C.GroupNames())) do out[#out + 1] = name end
    table.sort(out)
    return out
end

function N.Open()
    for i = #(D.db.nights or {}), 1, -1 do
        local n = D.db.nights[i]
        if not n.endAt or n.endAt == 0 then return n end
    end
end
local function latest() local l = D.db.nights or {}; return l[#l] end
local function timeText(t) return date and date("%I:%M %p", t):gsub("^0", "") or tostring(t) end

-- Whether this is a raid this addon should take attendance for: I'm master looter in a raid, mostly guildies.
function N.Eligible()
    if not (C.InRaid() and C.IsMasterLooter()) or D.db.opts.off then return false end
    return D.db.opts.guildOnly == false or (ns.A and ns.A.allowGroup) or C.GuildShare() >= 0.5
end

-- Keep the last raid list seen, so a night can still be ended properly after leaving the group or logging out.
function N.OnRoster()
    if not C.InGroup() then return end
    local list = groupList()
    if #list > 1 then D.db.lastRoster = { at = C.Now(), names = list } end
    N.Check()
end

-- Which group this raid is, guessed from the groups officers planned on the site: the group most of the planned
-- people in this raid are in, if that's clear. Returns the group, or nil to ask.
function N.GuessGroup()
    local s = D.db.sheet
    if not s or #(s.groups or {}) < 2 then return nil end
    local count, planned = {}, 0
    for key in pairs((C.GroupNames())) do
        local g = s.ga[key]
        if g then count[g] = (count[g] or 0) + 1; planned = planned + 1 end
    end
    local best, n = nil, 0
    for g, c in pairs(count) do if c > n then best, n = g, c end end
    if best and n >= 3 and n / planned >= 0.7 then return best end
    return nil
end

-- Start of night, asking which group it is when the guild runs more than one (no typing needed).
-- Relabel tonight's open night (the guess was wrong, or plans changed).
function N.SetGroup(g)
    local n = N.Open()
    if not n or not g then return end
    n.group = g; D.RefreshExport()
    ns.Print("Tonight's raid is now labeled " .. g .. ".")
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

function N.StartFlow(group)
    local groups = (D.db.sheet and D.db.sheet.groups) or {}
    group = group or D.db.opts.group
    if group or #groups < 2 then return N.Start(group) end
    local guess, a, b = N.GuessGroup(), groups[1], groups[2]
    if guess == b then a, b = b, a end
    local shown = C.AskChoice("Which group is taking attendance?" .. (guess and ("\n(Looks like " .. guess .. ".)") or ""), a, b,
        function() N.Start(a) end, function() N.Start(b) end, nil, "MDBIDS_GROUP")
    if not shown then N.Start(guess); ns.Print("Label this raid's group with /mdkp group <name>.") end
end

function N.Start(group)
    if N.Open() then ns.Print("Tonight's attendance is already started.") return end
    if not C.InGroup() then ns.Print("Join the raid first, then take attendance.") return end
    local now, list = C.Now(), groupList()
    D.db.nights = D.db.nights or {}
    table.insert(D.db.nights, { startAt = now, date = C.DateET(now), start = list, ["end"] = {}, endAt = 0, group = group or D.db.opts.group })
    D.db.lastRoster = { at = now, names = list }
    ns.M.Send("NS:" .. now, C.GroupChannel())
    ns.Print("Start of night" .. ((group or D.db.opts.group) and (" for " .. (group or D.db.opts.group)) or "") .. ": " .. #list .. " in the raid. End it with the End of night button or /mdkp night end.")
    D.RefreshExport()
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- how: marked (you pressed it), left (you left the raid), logout, recovered
function N.End(how)
    local n = N.Open()
    if not n then if how == "marked" then ns.Print("No night is open. Start one with /mdkp night start.") end return end
    local list = C.InGroup() and groupList() or {}
    if #list <= 1 and D.db.lastRoster then list = D.db.lastRoster.names end
    n["end"], n.endAt, n.how = list, C.Now(), how or "marked"
    if C.InGroup() then ns.M.Send("NE:" .. n.startAt .. ":" .. n.endAt, C.GroupChannel()) end
    if how == "marked" then ns.Print("End of night: " .. #list .. " in the raid. It goes to the site with tonight's loot.")
    elseif how == "left" then ns.Print("You left the raid, so tonight's attendance was ended with the last raid list (" .. #list .. " people). If the raid isn't over, rejoin and use /mdkp night reopen.") end
    D.RefreshExport()
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

function N.Reopen()
    local n = latest()
    if not n or not n.endAt or n.endAt == 0 then ns.Print("Tonight's attendance is still open.") return end
    n["end"], n.endAt, n.how = {}, 0, nil
    if C.InGroup() then ns.M.Send("NR:" .. n.startAt, C.GroupChannel()) end
    ns.Print("Picked tonight's attendance back up. End it when the raid's done.")
    D.RefreshExport()
    if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
end

-- The prompts. Called on roster and loot method changes, on login, on loot, and every minute.
local asking
function N.Check(fromLoot)
    if asking then return end
    local now, open = C.Now(), N.Open()
    if not open then
        if not N.Eligible() then return end
        local last = latest()
        if last and now - (last.startAt or 0) < 8 * 3600 then return end -- already did a night recently
        -- The night only starts when the loot master says so (/mdkp night start, /mdkpns, /mdkprs, /mdkp raid start).
        -- No popup: just a reminder in chat when loot comes up, at most every 15 minutes.
        if fromLoot and (D.db.snoozeStart or 0) <= now then
            D.db.snoozeStart = now + START_SNOOZE
            ns.Print("Tonight's attendance hasn't been taken. Type /mdkp night start (or /mdkpns) when you're ready.")
        end
        do return end
        asking = true
        local guess, groups = N.GuessGroup(), (D.db.sheet and D.db.sheet.groups) or {}
        local lead = fromLoot and "Loot's up, but tonight's attendance hasn't been taken." or "Raid night starting."
        local shown
        if #groups >= 2 then
            -- One box: pick the group to take attendance (the likely one first). The X or Escape means later.
            local a, b = groups[1], groups[2]
            if guess == b then a, b = b, a end
            shown = C.AskChoice(lead .. " Which group is taking attendance?" .. (guess and ("\n(Looks like " .. guess .. ".)") or ""), a, b,
                function() asking = false; N.Start(a) end, function() asking = false; N.Start(b) end,
                function() asking = false; D.db.snoozeStart = C.Now() + START_SNOOZE; ns.Print("OK. I'll ask again in 15 minutes, or use /mdkp night start.") end, "MDBIDS_NIGHT")
        else
            shown = C.AskYesNo(lead .. " Take attendance for the start of the night now?", "Take attendance", "Later",
                function() asking = false; N.Start() end,
                function() asking = false; D.db.snoozeStart = C.Now() + START_SNOOZE; ns.Print("OK. I'll ask again in 15 minutes, or use /mdkp night start.") end, "MDBIDS_NIGHT")
        end
        if not shown then asking = false; ns.Print("Tonight's attendance hasn't been taken. Type /mdkp night start.") end
    elseif now >= N.EndsAt(open) and now - open.startAt >= 30 * 60 and (D.db.snoozeEnd or 0) <= now then
        asking = true
        local shown = C.AskYesNo("It's " .. timeText(now) .. ", the raid's scheduled end. All done? End the night and take attendance.",
            "End of night", "Still going",
            function() asking = false; N.End("marked") end,
            function() asking = false; D.db.snoozeEnd = C.Now() + END_SNOOZE end, "MDBIDS_NIGHT")
        if not shown then asking = false; D.db.snoozeEnd = now + END_SNOOZE; ns.Print("Still raiding? When it's over, type /mdkp night end.") end
    end
end

function N.OnLeftGroup() if N.Open() then N.End("left") end end
function N.OnLogout() if N.Open() then N.End("logout") end end

-- Logged back in to the same raid soon after logging out (or leaving) mid-night: offer to pick it back up.
function N.OnLogin()
    local n = latest()
    if not n or not n.endAt or n.endAt == 0 then return end
    if (n.how ~= "logout" and n.how ~= "left") or C.Now() - n.endAt > 3 * 3600 or not C.InRaid() then return end
    local inRaid, back = C.GroupNames(), 0
    for _, name in ipairs(n.start or {}) do if inRaid[C.Key(name)] then back = back + 1 end end
    if back < math.max(2, #(n.start or {}) / 2) then return end
    C.AskYesNo("You " .. (n.how == "logout" and "logged out" or "left the raid") .. " during tonight's raid, so attendance was ended at " .. timeText(n.endAt) ..
        ". Still raiding? Pick it back up.", "Still raiding", "It's over", function() N.Reopen() end, nil, "MDBIDS_NIGHT")
end

-- Status line for the loot master window.
function N.Status()
    local n = N.Open()
    if n then return (n.group and (n.group .. ": ") or "") .. "night started " .. timeText(n.startAt) .. " (" .. #(n.start or {}) .. " here)", true end
    local l = latest()
    if l and C.Now() - (l.endAt or 0) < 8 * 3600 then return "Night ended " .. timeText(l.endAt), false end
    return "Attendance not taken yet", false
end

------------------------------------------------------------------------
-- Everyone's addon: note the loot master's start and end marks I was there for.
------------------------------------------------------------------------
function N.OnMark(sender, kind, msg)
    local lm = C.Key(sender)
    if not lm or lm == C.Key(C.PlayerName()) then return end
    D.db.marks = D.db.marks or {}
    if kind == "NS" then
        local at = tonumber(msg:match("^NS:(%d+)")); if not at then return end
        D.db.marks[lm .. "|" .. at] = { lm = sender, startAt = at, endAt = 0 }
    elseif kind == "NE" then
        local at, e = msg:match("^NE:(%d+):(%d+)"); at, e = tonumber(at), tonumber(e); if not at then return end
        local m = D.db.marks[lm .. "|" .. at] or { lm = sender, startAt = at, late = true }
        m.endAt = e; D.db.marks[lm .. "|" .. at] = m
    elseif kind == "NR" then
        local at = tonumber(msg:match("^NR:(%d+)")); local m = at and D.db.marks[lm .. "|" .. at]
        if m then m.endAt = 0 end
    end
end

------------------------------------------------------------------------
-- Recovery. The loot master asks at login; anyone holding their recent awards or marks answers.
------------------------------------------------------------------------
function N.Ask()
    local maxSeq, lastStart = D.db.seq or 0, 0
    for _, n in ipairs(D.db.nights or {}) do if (n.startAt or 0) > lastStart then lastStart = n.startAt end end
    ns.M.Send("RQ:" .. maxSeq .. ":" .. lastStart, "GUILD")
end

function N.Answer(sender, msg)
    local maxSeq, lastStart = msg:match("^RQ:(%d+):(%d+)")
    maxSeq, lastStart = tonumber(maxSeq), tonumber(lastStart)
    if not maxSeq then return end
    local lm, out = C.Key(sender), {}
    local since = C.Now() - 2 * 86400
    for _, r in pairs(D.db.log or {}) do
        if C.Key(r.lm) == lm and (r.seq or 0) > maxSeq and (r.at or 0) > since and not r.undone then
            out[#out + 1] = "AR:" .. r.seq .. ":" .. (r.at or 0) .. ":" .. (r.itemId or 0) .. ":" .. (r.price or 0) .. ":" .. (r.kind or "bid") .. ":" .. tostring(r.winner)
        end
    end
    for _, m in pairs(D.db.marks or {}) do
        if C.Key(m.lm) == lm and (m.startAt or 0) > lastStart and (m.startAt or 0) > since then
            out[#out + 1] = "NP:" .. m.startAt .. ":" .. (m.endAt or 0)
        end
    end
    -- Spread the answers out a little, so a whole raid answering doesn't flood.
    for i, msg2 in ipairs(out) do C.After(math.random() * 3 + i * 0.3, function() ns.M.Send(msg2, "WHISPER", sender) end) end
end

local recovered = { awards = 0, people = 0 }
local function reportSoon()
    if recovered.timer then return end
    recovered.timer = true
    C.After(12, function()
        recovered.timer = nil
        if recovered.awards > 0 or recovered.people > 0 then
            ns.Print("Got back " .. recovered.awards .. " award(s) and attendance for " .. recovered.people .. " raider(s) from raiders' addons. They'll go to the site with your next results.")
            recovered.awards, recovered.people = 0, 0
            D.RefreshExport()
            if ns.UI and ns.UI.Refresh then ns.UI.Refresh() end
        end
    end)
end

function N.OnRecoveredAward(msg)
    local seq, at, itemId, price, k, winner = msg:match("^AR:(%d+):(%d+):(%d+):(%d+):(%a*):(.+)$")
    seq, at = tonumber(seq), tonumber(at)
    if not seq then return end
    for _, r in ipairs(D.db.results) do if r.seq == seq and r.at == at then return end end
    itemId = tonumber(itemId); itemId = itemId ~= 0 and itemId or nil
    table.insert(D.db.results, { seq = seq, at = at, itemId = itemId, itemName = (itemId and C.ItemInfo(itemId)) or ("Item " .. (itemId or "?")),
        winner = C.Norm(winner), person = D.PersonOf(winner), price = tonumber(price), kind = k ~= "" and k or "bid", recovered = true, sheet = D.db.sheet and D.db.sheet.at or "" })
    if seq > (D.db.seq or 0) then D.db.seq = seq end
    recovered.awards = recovered.awards + 1
    reportSoon()
end

function N.OnPresence(sender, msg)
    local at, e = msg:match("^NP:(%d+):(%d+)")
    at, e = tonumber(at), tonumber(e)
    if not at then return end
    D.db.nights = D.db.nights or {}
    local night
    for _, n in ipairs(D.db.nights) do if n.startAt == at then night = n end end
    if night and not night.recovered then return end -- I still have this night: nothing to fix
    if not night then
        night = { startAt = at, date = C.DateET(at), start = { C.PlayerName() }, ["end"] = {}, endAt = 0, recovered = true, group = D.db.opts.group }
        table.insert(D.db.nights, night)
        table.sort(D.db.nights, function(a, b) return (a.startAt or 0) < (b.startAt or 0) end)
    end
    local who = C.Norm(sender)
    local function add(list, name) for _, x in ipairs(list) do if C.Key(x) == C.Key(name) then return false end end table.insert(list, name) return true end
    if add(night.start, who) then recovered.people = recovered.people + 1 end
    if e and e > 0 then
        add(night["end"], who)
        if e > (night.endAt or 0) then night.endAt = e; night.how = "recovered" end
    end
    reportSoon()
end
