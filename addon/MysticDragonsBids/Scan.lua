local _, ns = ...
-- Item scan, run by hand (/mdkp scan test). Step one: find where the game keeps item numbers and what an
-- addon can read from a revealed item's tooltip. Nothing here runs on its own.
local C = ns.C
local S = {}
ns.S = S

local has = function(f) return type(f) == "function" end

-- Does the game know an item with this number? (No server call: only what's in the game files.)
local function exists(id)
    if C_Item and has(C_Item.GetItemInfoInstant) then return C_Item.GetItemInfoInstant(id) ~= nil end
    if has(GetItemInfoInstant) then return GetItemInfoInstant(id) ~= nil end
    return false
end

local function equipLoc(id)
    local f = (C_Item and C_Item.GetItemInfoInstant) or GetItemInfoInstant
    if not has(f) then return nil end
    local _, _, _, loc = f(id)
    return loc
end

-- The lines of an item's tooltip, as the game would show them.
local scanTip
function S.TooltipLines(id)
    local out = {}
    if C_TooltipInfo and has(C_TooltipInfo.GetItemByID) then
        local data = C_TooltipInfo.GetItemByID(id)
        for _, l in ipairs(data and data.lines or {}) do
            local left, right = l.leftText, l.rightText
            if C.IsSecret(left) or C.IsSecret(right) then return out end
            if left and left ~= "" then out[#out + 1] = right and right ~= "" and (left .. " | " .. right) or left end
        end
        if #out > 0 then return out end
    end
    if not scanTip then
        scanTip = CreateFrame("GameTooltip", "MDBidsScanTip", nil, "GameTooltipTemplate")
        scanTip:SetOwner(WorldFrame or UIParent, "ANCHOR_NONE")
    end
    scanTip:ClearLines()
    scanTip:SetHyperlink("item:" .. id)
    for n = 1, (scanTip:NumLines() or 0) do
        local L, R = _G["MDBidsScanTipTextLeft" .. n], _G["MDBidsScanTipTextRight" .. n]
        local left, right = L and L:GetText(), R and R:GetText()
        if C.IsSecret(left) or C.IsSecret(right) then return out end
        if left and left ~= "" then out[#out + 1] = right and right ~= "" and (left .. " | " .. right) or left end
    end
    return out
end

-- Step one: count items in each block of 10,000 numbers, then read a few tooltips from the newest blocks.
function S.Test()
    if S.running then ns.Print("A scan is already running.") return end
    if not (C_Item and has(C_Item.GetItemInfoInstant)) and not has(GetItemInfoInstant) then
        ns.Print("This patch doesn't let addons look items up by number, so the scan can't work here.") return
    end
    S.running = true
    local MAX, CHUNK, BLOCK = 400000, 4000, 10000
    local counts, equip, samplesFrom = {}, {}, {}
    local id = 1
    ns.Print("Item scan test: counting items by number (up to " .. MAX .. "). This takes a few seconds; keep playing.")
    local function step()
        local stop = math.min(MAX, id + CHUNK - 1)
        for i = id, stop do
            if exists(i) then
                local b = math.floor(i / BLOCK)
                counts[b] = (counts[b] or 0) + 1
                local loc = equipLoc(i)
                if loc and loc ~= "" and loc ~= "INVTYPE_NON_EQUIP_IGNORE" and loc ~= "INVTYPE_NON_EQUIP" then
                    equip[b] = (equip[b] or 0) + 1
                    samplesFrom[b] = samplesFrom[b] or {}
                    local list = samplesFrom[b]
                    list[#list + 1] = i
                    if #list > 400 then table.remove(list, 1) end -- keep the highest numbers in the block
                end
            end
        end
        id = stop + 1
        if id <= MAX then return C.After(0, step) end
        S.Report(counts, equip, samplesFrom)
    end
    step()
end

function S.Report(counts, equip, samplesFrom)
    local blocks = {}
    for b in pairs(counts) do blocks[#blocks + 1] = b end
    table.sort(blocks)
    local parts, total = {}, 0
    for _, b in ipairs(blocks) do
        total = total + counts[b]
        parts[#parts + 1] = (b * 10) .. "k: " .. counts[b] .. (equip[b] and (" (" .. equip[b] .. " gear)") or "")
    end
    ns.Print("Found " .. total .. " items. By number:")
    for i = 1, #parts, 6 do ns.Print("  " .. table.concat(parts, ", ", i, math.min(#parts, i + 5))) end
    -- Ask the game for a few pieces of gear from the newest blocks (revealed items fill in; hidden ones stay empty).
    local picks = {}
    for i = #blocks, 1, -1 do
        local list = samplesFrom[blocks[i]]
        if list then
            for k = #list, math.max(1, #list - 39), -1 do picks[#picks + 1] = list[k] end
        end
        if #picks >= 120 then break end
    end
    for _, pid in ipairs(picks) do
        if C_Item and has(C_Item.RequestLoadItemDataByID) then C_Item.RequestLoadItemDataByID(pid) end
    end
    ns.Print("Reading tooltips from the newest gear...")
    C.After(4, function()
        local shown, revealed, hidden = 0, 0, 0
        local keep = {}
        for _, pid in ipairs(picks) do
            local lines = S.TooltipLines(pid)
            if #lines > 1 then
                revealed = revealed + 1
                keep[#keep + 1] = { id = pid, lines = lines }
            else hidden = hidden + 1 end
        end
        ns.Print("Of " .. #picks .. " newest gear items checked: " .. revealed .. " readable, " .. hidden .. " empty (probably not revealed yet).")
        for _, k in ipairs(keep) do
            if shown >= 3 then break end
            shown = shown + 1
            ns.Print("  #" .. k.id .. ": " .. table.concat(k.lines, " / ", 1, math.min(#k.lines, 9)))
        end
        local journal = S.JournalTest()
        local ofa = S.OneForAllTest()
        ns.D.db.scanTest = { at = C.Now(), counts = counts, samples = keep, journal = journal, ofa = ofa }
        ns.Print("Done. Screenshot these lines and send them over. Nothing else changed.")
        S.running = false
    end)
end

-- Does the game's Adventure Guide (dungeon journal) know the raids, their bosses and their loot?
-- If it does, the scan can tell the site which boss drops what.
function S.JournalTest()
    local out = {}
    if not (has(EJ_GetNumTiers) and has(EJ_SelectTier) and has(EJ_GetInstanceByIndex)) then
        ns.Print("Adventure Guide: not available to addons on this patch.")
        return out
    end
    local raids = {}
    for tier = 1, EJ_GetNumTiers() do
        EJ_SelectTier(tier)
        local i = 1
        while true do
            local id, name = EJ_GetInstanceByIndex(i, true) -- raids
            if not id then break end
            raids[#raids + 1] = { id = id, name = name }
            i = i + 1
        end
    end
    local names = {}
    for _, r in ipairs(raids) do names[#names + 1] = r.name end
    ns.Print("Adventure Guide raids (" .. #raids .. "): " .. (#names > 0 and table.concat(names, ", ") or "none"))
    -- Bosses and loot for the newest raids.
    for k = #raids, math.max(1, #raids - 2), -1 do
        local r = raids[k]
        if has(EJ_SelectInstance) and has(EJ_GetEncounterInfoByIndex) then
            EJ_SelectInstance(r.id)
            local bosses, b = {}, 1
            while true do
                local bname, _, encId = EJ_GetEncounterInfoByIndex(b, r.id)
                if not bname then break end
                local loot = 0
                if has(EJ_SelectEncounter) and has(EJ_GetNumLoot) then
                    EJ_SelectEncounter(encId)
                    loot = EJ_GetNumLoot() or 0
                end
                bosses[#bosses + 1] = bname .. " (" .. loot .. " items)"
                b = b + 1
            end
            out[#out + 1] = { raid = r.name, bosses = bosses }
            ns.Print("  " .. r.name .. ": " .. (#bosses > 0 and table.concat(bosses, ", ") or "no bosses listed"))
        end
    end
    return out
end

-- OneForAll (GPLv3) ships Forever's raid loot tables. Look at how it keeps them, so the scan can read
-- them later. Only names and sizes are printed here.
function S.OneForAllTest()
    local found = {}
    local loaded = (C_AddOns and has(C_AddOns.IsAddOnLoaded) and C_AddOns.IsAddOnLoaded("OneForAll")) or (has(IsAddOnLoaded) and IsAddOnLoaded("OneForAll"))
    for k, v in pairs(_G) do
        if type(k) == "string" and type(v) == "table" and (k:find("^OneForAll") or k:find("^OFA") or k:find("^Ofa")) then
            local keys, n = {}, 0
            for kk, vv in pairs(v) do
                n = n + 1
                if #keys < 12 then keys[#keys + 1] = tostring(kk) .. (type(vv) == "table" and "{}" or "") end
            end
            found[#found + 1] = { name = k, size = n, keys = keys }
        end
    end
    table.sort(found, function(a, b) return a.name < b.name end)
    ns.Print("OneForAll: " .. (loaded and "loaded" or "not loaded (or named differently)") .. ", " .. #found .. " shared table" .. (#found == 1 and "" or "s") .. " found.")
    for i = 1, math.min(#found, 8) do
        local f = found[i]
        ns.Print("  " .. f.name .. " (" .. f.size .. "): " .. table.concat(f.keys, ", "))
    end
    return found
end

-- The full scan (/mdkp scan), run by hand now and then: reads the tooltip of every item the game knows in
-- Forever's number range and saves them as one text line for the site. Your next "Sync with the game" on
-- the DKP tab sends them over, so the site can show stats for every revealed item.
local FROM, TO = 190000, 299999
local function clean(s)
    s = tostring(s or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|c[^|]*:", ""):gsub("|r", ""):gsub("|T.-|t", "")
    return (s:gsub("[~;%^#\"\\\n\r]", " "))
end
local function quality(id)
    local f = (C_Item and C_Item.GetItemInfo) or GetItemInfo
    if not has(f) then return "" end
    local name, _, q = f(id)
    return name and tostring(q or "") or ""
end

function S.Full()
    if S.running then ns.Print("A scan is already running.") return end
    S.running = true
    local ids = {}
    for i = FROM, TO do if exists(i) then ids[#ids + 1] = i end end
    ns.Print("Item scan: reading " .. #ids .. " items. This takes a couple of minutes; keep playing. /mdkp scan stop cancels.")
    local got, empty, n, BATCH = {}, 0, 1, 40
    local function readBatch(list)
        for _, id in ipairs(list) do
            local lines = S.TooltipLines(id)
            if #lines > 1 then
                local parts = {}
                for k = 1, math.min(#lines, 30) do parts[#parts + 1] = clean(lines[k]) end
                got[#got + 1] = id .. "~" .. quality(id) .. "~" .. table.concat(parts, "^")
            else empty = empty + 1 end
        end
    end
    local function step()
        if not S.running then ns.Print("Item scan stopped. Nothing was saved.") return end
        local list = {}
        for k = n, math.min(#ids, n + BATCH - 1) do
            list[#list + 1] = ids[k]
            if C_Item and has(C_Item.RequestLoadItemDataByID) then C_Item.RequestLoadItemDataByID(ids[k]) end
        end
        n = n + BATCH
        C.After(0.4, function()
            readBatch(list)
            if n <= #ids then
                if (n - 1) % 2000 == 0 then ns.Print("Item scan: " .. (n - 1) .. " of " .. #ids .. "...") end
                return step()
            end
            ns.D.db.itemscan = "MDITEMS1:" .. C.Now() .. "#" .. table.concat(got, ";")
            S.running = false
            ns.Print("Item scan done: " .. #got .. " items saved, " .. empty .. " still hidden. /reload, then Sync with the game on the DKP tab to send them to the site.")
        end)
    end
    step()
end
