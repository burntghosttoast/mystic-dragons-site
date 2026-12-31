-- Mystic Dragons Bids: every call into the game goes through this file.
-- When a patch changes something, this is the one place to fix it. Each function checks the
-- game API exists before using it, so a missing call turns one feature off instead of breaking all of it.
--
-- WoW: Forever facts this file is built around (build 1.60.1, interface 16001):
--   * Forever runs the retail UI and API, with Master Loot (Enum.LootMethod.Masterlooter).
--   * Names have a surname with a space ("Swift Arrow"). UnitName gives the first name only; the
--     roster, chat and addon messages give the whole name; /w and SendChatMessage want a hyphen for the space.
--   * Chat lines (whispers, raid warnings) an addon sends from a timer or an event are silently dropped.
--     Only lines sent during a click get through. Addon messages are fine.
--   * During a boss fight, chat can arrive as "secret" values that addon code may not read.
--   * The server throttles more than about 30 whispers a minute.
local addonName, ns = ...
local C = {}
ns.C = C

-- The version comes from the .toc, so it's never out of step with the release (it used to be typed here and was stuck at 0.5.10).
do
    local get = (C_AddOns and C_AddOns.GetAddOnMetadata) or GetAddOnMetadata
    local ok, v = pcall(get or function() end, addonName, "Version")
    C.VERSION = (ok and type(v) == "string" and v:match("^%d+%.%d+%.%d+")) or "0.0.0"
end
C.PREFIX = "MDBids"

local function has(f) return type(f) == "function" end

-- Secret values (retail system on Forever): true when any argument can't be read by addon code.
function C.IsSecret(...)
    if not has(issecretvalue) then return false end
    for i = 1, select("#", ...) do
        if issecretvalue((select(i, ...))) then return true end
    end
    return false
end

-- A name the way the site writes it: "Swift Arrow". Hyphens (the whisper form) become spaces,
-- extra spaces go, and every word keeps the game's capitals.
function C.Norm(name)
    if type(name) ~= "string" or C.IsSecret(name) then return nil end
    name = name:gsub("%-", " "):gsub("%s+", " "):gsub("^%s+", ""):gsub("%s+$", "")
    if name == "" then return nil end
    return name
end
function C.Key(name) local n = C.Norm(name); return n and n:lower() or nil end

-- Find a name in a list keyed by C.Key. The game sometimes gives only a first name ("Gog") for group
-- members and the full name ("Gog Blessyou") on whispers, or the other way round, so fall back to the
-- first name when exactly one entry shares it.
function C.FindIn(list, name)
    local key = C.Key(name)
    if not key or not list then return nil end
    if list[key] then return key end
    local first, hit = key:match("^(%S+)"), nil
    for k in pairs(list) do
        if k:match("^(%S+)") == first then
            if hit then return nil end
            hit = k
        end
    end
    return hit
end

-- The form /w and SendChatMessage take: the space as a hyphen.
function C.WhisperName(name) return (C.Norm(name) or ""):gsub(" ", "-") end

-- My full name ("Swift Arrow"), not the first name UnitName gives on Forever.
function C.PlayerName()
    if has(UnitFullName) then
        local first, second = UnitFullName("player")
        if not C.IsSecret(first, second) and first and second and second ~= "" and not second:find("%.") then
            return C.Norm(first .. " " .. second)
        end
    end
    return C.Norm(has(UnitName) and UnitName("player") or nil)
end

function C.InRaid() return has(IsInRaid) and IsInRaid() or false end
function C.InGroup() return has(IsInGroup) and IsInGroup() or false end
function C.GroupChannel() return C.InRaid() and "RAID" or (C.InGroup() and "PARTY" or nil) end

-- Everyone in the group by full name, plus whether that list could be read at all.
function C.GroupNames()
    local out, ok = {}, true
    if C.InRaid() and has(GetRaidRosterInfo) and has(GetNumGroupMembers) then
        for i = 1, GetNumGroupMembers() do
            local name = GetRaidRosterInfo(i)
            if C.IsSecret(name) or not name then ok = false else out[C.Key(name)] = C.Norm(name) end
        end
    else
        local me = C.PlayerName(); if me then out[C.Key(me)] = me end
        if has(GetNumSubgroupMembers) then
            for i = 1, GetNumSubgroupMembers() do
                -- Party units don't always give the full name the way the raid list does, so try each way the
                -- game offers and keep the fullest one (C.FindIn matches a first name when that's all we get).
                local unit, best = "party" .. i, nil
                local n, s = has(UnitFullName) and UnitFullName(unit)
                local tries = {
                    n and s and s ~= "" and not C.IsSecret(n, s) and not s:find("%.") and (n .. " " .. s) or nil,
                    has(GetUnitName) and GetUnitName(unit, true) or nil,
                    has(UnitName) and UnitName(unit) or nil,
                    n,
                }
                for _, v in ipairs(tries) do
                    if v and not C.IsSecret(v) then
                        local full = C.Norm(v)
                        if full and (not best or #full > #best) then best = full end
                    end
                end
                if best then out[C.Key(best)] = best else ok = false end
            end
        end
    end
    return out, ok
end

-- Whether I'm the master looter (or alone, for solo testing).
function C.IsMasterLooter()
    if not C.InGroup() then return true end
    if has(GetLootMethod) then
        local method, partyID, raidID = GetLootMethod()
        if method == "master" then return partyID == 0 or (raidID and has(UnitIsUnit) and UnitIsUnit("raid" .. raidID, "player")) or false end
    end
    if C_PartyInfo and has(C_PartyInfo.GetLootMethod) and Enum and Enum.LootMethod then
        local method, partyID, raidID = C_PartyInfo.GetLootMethod()
        if method == Enum.LootMethod.Masterlooter then return partyID == 0 or (raidID and UnitIsUnit("raid" .. raidID, "player")) or false end
    end
    return false
end

-- Whether I can post to raid warning (leader or assistant); otherwise announcements go to raid chat.
function C.CanRaidWarn()
    if not C.InRaid() then return false end
    return (has(UnitIsGroupLeader) and UnitIsGroupLeader("player")) or (has(UnitIsGroupAssistant) and UnitIsGroupAssistant("player")) or false
end

-- Guild rank index (0 GM, 1 officer). Used to trust a balance sheet only from officers.
-- Ask the server for the guild roster (the game only fills it in when asked).
function C.RequestGuildRoster()
    if C_GuildInfo and has(C_GuildInfo.GuildRoster) then C_GuildInfo.GuildRoster()
    elseif has(GuildRoster) then GuildRoster() end
end
function C.GuildRankOf(name)
    if not (has(GetNumGuildMembers) and has(GetGuildRosterInfo)) then return nil end
    local key = C.Key(name)
    for i = 1, GetNumGuildMembers() do
        local n, _, rankIndex = GetGuildRosterInfo(i)
        if n and not C.IsSecret(n) and C.Key(n) == key then return rankIndex end
    end
    return nil
end
function C.MyGuildRank() return C.GuildRankOf(C.PlayerName() or "") end
-- How much of my group is in my guild (0 to 1). Unknown names count as not in the guild.
function C.GuildShare()
    if not (has(GetNumGuildMembers) and has(GetGuildRosterInfo)) then return 0 end
    local guild = {}
    for i = 1, GetNumGuildMembers() do
        local n = GetGuildRosterInfo(i)
        if n and not C.IsSecret(n) then guild[C.Key(n)] = true end
    end
    local total, in_ = 0, 0
    for key in pairs((C.GroupNames())) do total = total + 1; if guild[key] then in_ = in_ + 1 end end
    return total > 0 and in_ / total or 0
end

-- Item info. Returns name, link, quality, icon; nil until the game has the item cached.
function C.ItemInfo(item)
    local get = (C_Item and C_Item.GetItemInfo) or GetItemInfo
    if not has(get) then return nil end
    local name, link, quality, _, _, _, _, _, _, icon = get(item)
    return name, link, quality, icon
end
function C.ItemIcon(item)
    if C_Item and has(C_Item.GetItemIconByID) and tonumber(item) then return C_Item.GetItemIconByID(tonumber(item)) end
    local _, _, _, icon = C.ItemInfo(item); return icon
end
function C.ItemIdFromLink(link)
    if type(link) ~= "string" or C.IsSecret(link) then return nil end
    return tonumber(link:match("item:(%d+)"))
end

-- Loot window
-- Where loot came from, for grouping in the loot master window: the boss's name, or "Trash".
local lastBoss -- { name, at } from the last boss kill
function C.NoteEncounter(name, success)
    if success and type(name) == "string" and not C.IsSecret(name) then lastBoss = { name = name, at = C.Now() } end
end
function C.LootSource()
    local u, name = "target", nil
    if has(UnitExists) and UnitExists(u) and has(UnitIsDead) and UnitIsDead(u) and has(UnitName) then
        name = UnitName(u)
        if C.IsSecret(name) then name = nil end
    end
    if name then
        local boss = (has(UnitIsBossMob) and UnitIsBossMob(u)) or (has(UnitClassification) and UnitClassification(u) == "worldboss")
        if C.IsSecret(boss) then boss = false end
        if boss then return name end
        if lastBoss and name == lastBoss.name then return name end
        return "Trash"
    end
    -- No dead target (looted by clicking the corpse): a boss killed in the last few minutes, else trash.
    if lastBoss and C.Now() - lastBoss.at < 300 then return lastBoss.name end
    return "Trash"
end

function C.NumLootItems() return has(GetNumLootItems) and GetNumLootItems() or 0 end
function C.LootSlot(slot)
    if not has(GetLootSlotLink) then return nil end
    local link = GetLootSlotLink(slot)
    if not link or C.IsSecret(link) then return nil end
    local quality
    if has(GetLootSlotInfo) then local _, _, _, _, q = GetLootSlotInfo(slot); quality = q end
    return link, quality
end

-- Hand an item from the open loot window to a player. Returns true when the game took it.
function C.GiveLoot(slot, name)
    if not (has(GiveMasterLoot) and has(GetMasterLootCandidate) and slot) then return false, "Master loot isn't available." end
    local want = C.Key(name)
    for i = 1, 40 do
        local cand = GetMasterLootCandidate(slot, i)
        if cand and not C.IsSecret(cand) and C.Key(cand) == want then GiveMasterLoot(slot, i); return true end
    end
    return false, "They aren't eligible for that item (out of range, or the loot window closed)."
end

-- Addon messages. Fine from events and timers on Forever.
function C.RegisterPrefix()
    local reg = (C_ChatInfo and C_ChatInfo.RegisterAddonMessagePrefix) or RegisterAddonMessagePrefix
    if has(reg) then reg(C.PREFIX) end
end
function C.SendAddon(msg, channel, target)
    local send = (C_ChatInfo and C_ChatInfo.SendAddonMessage) or SendAddonMessage
    if not has(send) or not channel then return false end
    if C_ChatInfo and has(C_ChatInfo.InChatMessagingLockdown) and C_ChatInfo.InChatMessagingLockdown() then return false, "lockdown" end
    send(C.PREFIX, msg, channel, channel == "WHISPER" and C.WhisperName(target) or nil)
    return true
end

-- Chat lines. Only call these from a click (see the top of this file).
function C.SendChat(text, channel, target)
    if not has(SendChatMessage) or not text then return false end
    if channel == "RAID_WARNING" and not C.CanRaidWarn() then channel = C.GroupChannel() end
    if not channel then print("|cffCDB07CMD Bids|r " .. text); return true end
    if channel == "WHISPER" then target = C.WhisperName(target) end
    SendChatMessage(text, channel, nil, target)
    return true
end

function C.Now() return has(GetServerTime) and GetServerTime() or time() end
-- Days since 1970-01-01 for a date, and back.
local function daysFrom(y, m, d)
    if m <= 2 then y = y - 1 end
    local era = math.floor(y / 400)
    local yoe = y - era * 400
    local mp = m > 2 and m - 3 or m + 9
    local doy = math.floor((153 * mp + 2) / 5) + d - 1
    local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
    return era * 146097 + doe - 719468
end
local function civil(days)
    local z = days + 719468
    local era = math.floor(z / 146097)
    local doe = z - era * 146097
    local yoe = math.floor((doe - math.floor(doe / 1460) + math.floor(doe / 36524) - math.floor(doe / 146096)) / 365)
    local y = yoe + era * 400
    local doy = doe - (365 * yoe + math.floor(yoe / 4) - math.floor(yoe / 100))
    local mp = math.floor((5 * doy + 2) / 153)
    local d = doy - math.floor((153 * mp + 2) / 5) + 1
    local m = mp < 10 and mp + 3 or mp - 9
    if m <= 2 then y = y + 1 end
    return y, m, d
end
-- US Eastern offset from UTC at a unix time: -4 hours in daylight time (2nd Sunday of March to 1st Sunday of November), else -5.
function C.EtOffset(t)
    t = t or C.Now()
    local y = civil(math.floor(t / 86400))
    local function nthSunday(m, n) local d1 = daysFrom(y, m, 1); local dow = (d1 + 4) % 7; return d1 + (7 - dow) % 7 + 7 * (n - 1) end
    local startT = nthSunday(3, 2) * 86400 + 7 * 3600 -- 2 AM EST
    local endT = nthSunday(11, 1) * 86400 + 6 * 3600   -- 2 AM EDT
    return (t >= startT and t < endT) and -4 * 3600 or -5 * 3600
end
-- A unix time as a US Eastern date, "2026-12-09".
function C.DateET(t)
    t = t or C.Now()
    local y, m, d = civil(math.floor((t + C.EtOffset(t)) / 86400))
    return string.format("%04d-%02d-%02d", y, m, d)
end
-- A unix time as US Eastern date and time, "Nov 30, 12:35 PM ET".
function C.WhenET(t)
    local l = t + C.EtOffset(t)
    local y, m, d = civil(math.floor(l / 86400))
    local secs = l % 86400
    local h, mi = math.floor(secs / 3600), math.floor(secs % 3600 / 60)
    local months = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" }
    return string.format("%s %d, %d:%02d %s ET", months[m], d, (h + 11) % 12 + 1, mi, h < 12 and "AM" or "PM")
end
function C.After(sec, fn) if C_Timer and has(C_Timer.After) then C_Timer.After(sec, fn) end end

-- Trading: who's in the trade window, finding an item in your bags, putting it in the trade.
function C.TradePartner()
    if not has(UnitName) then return nil end
    local n, realm = UnitName("NPC")
    if C.IsSecret(n) then return nil end
    return C.Norm(n)
end
local function bagApi()
    local CC = C_Container or {}
    return CC.GetContainerNumSlots or GetContainerNumSlots, CC.GetContainerItemID or GetContainerItemID, CC.PickupContainerItem or PickupContainerItem
end
function C.FindInBags(itemId, skip)
    local numSlots, itemIdAt = bagApi()
    if not (has(numSlots) and has(itemIdAt)) then return nil end
    for bag = 0, (NUM_BAG_SLOTS or 4) do
        for slot = 1, (numSlots(bag) or 0) do
            if itemIdAt(bag, slot) == itemId and not (skip and skip[bag .. ":" .. slot]) then return bag, slot end
        end
    end
end
function C.PutInTrade(bag, slot)
    local _, _, pickup = bagApi()
    if not (has(pickup) and has(ClickTradeButton) and has(GetTradePlayerItemLink)) then return false end
    for i = 1, (MAX_TRADABLE_ITEMS or 6) do
        if not GetTradePlayerItemLink(i) then
            if has(ClearCursor) then ClearCursor() end
            pickup(bag, slot)
            ClickTradeButton(i)
            return true
        end
    end
    return false
end
function C.IsTradeDone(msgType, msg) return ERR_TRADE_COMPLETE and (msg == ERR_TRADE_COMPLETE or msgType == ERR_TRADE_COMPLETE) end

-- A yes/no box in the middle of the screen. Returns false if the game has no popup to show.
function C.AskYesNo(text, yes, no, onYes, onNo, which, timeout)
    if not (StaticPopupDialogs and has(StaticPopup_Show)) then return false end
    which = which or "MDBIDS_ASK"
    StaticPopupDialogs[which] = { text = text, button1 = yes, button2 = no, OnAccept = function() onYes() end,
        OnCancel = function(_, _, reason) if onNo and reason == "clicked" then onNo() end end,
        timeout = timeout or 0, whileDead = true, hideOnEscape = true, preferredIndex = 3 }
    StaticPopup_Show(which)
    return true
end

-- A box with two choices and an X to close it (closing, or Escape, calls onLater).
function C.AskChoice(text, a, b, onA, onB, onLater, which)
    if not (StaticPopupDialogs and has(StaticPopup_Show)) then return false end
    which = which or "MDBIDS_CHOICE"
    local chosen = false
    StaticPopupDialogs[which] = { text = text, button1 = a, button2 = b, closeButton = true,
        OnShow = function() chosen = false end,
        OnAccept = function() chosen = true; onA() end,
        OnCancel = function(_, _, reason) if reason == "clicked" then chosen = true; onB() end end,
        OnHide = function() if not chosen and onLater then onLater() end end,
        timeout = 0, whileDead = true, hideOnEscape = true, preferredIndex = 3 }
    StaticPopup_Show(which)
    return true
end

-- What /mdkp check reports: every game call this addon uses, and whether this patch has it.
function C.Check()
    local list = {
        { "Addon messages", (C_ChatInfo and C_ChatInfo.SendAddonMessage) or SendAddonMessage },
        { "Master loot: give item", GiveMasterLoot },
        { "Master loot: candidates", GetMasterLootCandidate },
        { "Loot window", GetLootSlotLink },
        { "Item info", (C_Item and C_Item.GetItemInfo) or GetItemInfo },
        { "Raid roster", GetRaidRosterInfo },
        { "Guild roster", GetGuildRosterInfo },
        { "Chat", SendChatMessage },
        { "Chat filter", ChatFrame_AddMessageEventFilter },
        { "Full names", UnitFullName },
        { "Timers", C_Timer and C_Timer.After },
        { "Trade: put items in", ClickTradeButton },
        { "Trade: bag items", select(2, bagApi()) },
    }
    local out = {}
    for _, row in ipairs(list) do out[#out + 1] = { row[1], has(row[2]) } end
    return out
end
