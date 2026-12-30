-- Guild loot: what the loot master keeps from raid on the guild's behalf, and what it earns.
-- While a raid night is open (attendance taken), it logs the coin you loot and every green-or-better
-- item that lands in your bags. Items that go to a bid winner, or that you equip, drop off.
-- The rest is followed until it's sold (auction mail or a vendor), disenchanted (the dust and
-- essences become guild mats, and their sales count too), or handed to someone.
-- Guild bank gold deposits count as paying it back. /mdkp guildloot shows where it stands.
local addonName, ns = ...
local C, D = ns.C, ns.D
local GL = {}
ns.GL = GL

local DISENCHANT = 13262

local function db()
    D.db.gl = D.db.gl or {}
    local g = D.db.gl
    g.nights = g.nights or {}   -- key -> { date, group, coin }
    g.items = g.items or {}     -- { id, link, name, q, at, night, state, money, to }
    g.mats = g.mats or {}       -- id -> { name, n (guild's count), frac (guild's share of your stack), sold }
    g.paid = g.paid or {}       -- { at, money, how }
    g.seenMail = g.seenMail or {}
    return g
end
GL.DB = db

local function has(f) return type(f) == "function" end
local function count(id) -- in bags and bank
    if C_Item and has(C_Item.GetItemCount) then return C_Item.GetItemCount(id, true) or 0 end
    if has(GetItemCount) then return GetItemCount(id, true) or 0 end
    return 0
end
local function equipped(id) return (C_Item and has(C_Item.IsEquippedItem) and C_Item.IsEquippedItem(id)) or (has(IsEquippedItem) and IsEquippedItem(id)) or false end
local function money() return has(GetMoney) and GetMoney() or 0 end
local function sellPrice(id)
    local get = (C_Item and C_Item.GetItemInfo) or GetItemInfo
    if not has(get) then return 0 end
    return select(11, get(id)) or 0
end
function GL.Coin(c)
    c = math.floor(c or 0)
    local g, s, cu = math.floor(c / 10000), math.floor(c / 100) % 100, c % 100
    local out = {}
    if g > 0 then out[#out + 1] = g .. "g" end
    if s > 0 then out[#out + 1] = s .. "s" end
    if cu > 0 or #out == 0 then out[#out + 1] = cu .. "c" end
    return table.concat(out, " ")
end

-- The open raid night this loot belongs to (only while I'm running one).
local function nightKey()
    local n = ns.N and ns.N.Open and ns.N.Open()
    if not n or not C.InGroup() then return nil end
    local key = (n.date or "?") .. "|" .. (n.group or "")
    local g = db()
    g.nights[key] = g.nights[key] or { date = n.date, group = n.group, coin = 0 }
    return key
end

local function kept(id)
    local out = {}
    for _, it in ipairs(db().items) do if it.id == id and it.state == "kept" then out[#out + 1] = it end end
    return out
end

-- Coin: "You loot 1 Gold, 2 Silver" or "Your share of the loot is 3 Silver, 4 Copper."
function GL.OnMoney(msg)
    local key = nightKey()
    if not key or type(msg) ~= "string" or C.IsSecret(msg) then return end
    local c = (tonumber(msg:match("(%d+) [Gg]old")) or 0) * 10000 + (tonumber(msg:match("(%d+) [Ss]ilver")) or 0) * 100 + (tonumber(msg:match("(%d+) [Cc]opper")) or 0)
    if c > 0 then local n = db().nights[key]; n.coin = (n.coin or 0) + c end
end

local deUntil = 0
-- Items: "You receive loot: [item]x2." Raid loot while a night is open; enchanting mats right after a disenchant.
function GL.OnLoot(msg)
    if type(msg) ~= "string" or C.IsSecret(msg) or not msg:find("^You receive") then return end
    local link = msg:match("(|c[^|]*|H.-|h|r)")
    local id = C.ItemIdFromLink(link)
    if not id then return end
    local n = tonumber(msg:match("|rx(%d+)")) or 1
    local name, _, q = C.ItemInfo(link)
    q = q or tonumber(link:match("|cnIQ(%d)")) or 0
    name = name or link:match("%[(.-)%]")
    if C.Now() <= deUntil then
        -- Disenchanting a guild item: what came out is the guild's.
        local g = db()
        local m = g.mats[id] or { name = name, n = 0, frac = 1, sold = 0 }
        m.name = name or m.name
        m.n = m.n + n
        C.After(1, function() local total = count(id); m.frac = total > 0 and math.min(1, m.n / total) or 1 end)
        g.mats[id] = m
        return
    end
    local key = nightKey()
    if not key or q < 2 then return end
    local g = db()
    for _ = 1, n do g.items[#g.items + 1] = { id = id, link = link, name = name, q = q, at = C.Now(), night = key, state = "kept" } end
end

-- Work out what happened to kept items: won by someone, equipped, or gone from your bags.
local merchantOpen, deWatch = false, nil
function GL.Reconcile()
    local g = db()
    local me = C.Key(C.PlayerName())
    -- Awards: an item someone won (paid DKP) isn't guild loot; one I won myself is mine.
    local used = {}
    for _, r in ipairs(D.db.results or {}) do
        if r.itemId and not r.undone and not r.test then
            for _, it in ipairs(g.items) do
                if it.id == r.itemId and it.state == "kept" and not used[it] and (r.at or 0) >= (it.at or 0) - 900 then
                    used[it] = true
                    it.state = (C.Key(r.winner) == me) and "won" or "awarded"
                    it.to = r.winner
                    break
                end
            end
        end
    end
    -- Equipped without a bid: it's yours, not the guild's.
    for _, it in ipairs(g.items) do if it.state == "kept" and equipped(it.id) and count(it.id) < #kept(it.id) then it.state = "equipped" end end
    -- Anything still "kept" that's no longer in your bags or bank.
    local byId = {}
    for _, it in ipairs(g.items) do if it.state == "kept" then byId[it.id] = (byId[it.id] or 0) + 1 end end
    for id, want in pairs(byId) do
        local missing = want - count(id)
        if missing > 0 then
            for _, it in ipairs(kept(id)) do
                if missing <= 0 then break end
                if merchantOpen then
                    it.state, it.money = "vendored", sellPrice(id)
                elseif deWatch and C.Now() - deWatch <= 6 then
                    it.state = "disenchanted"
                else
                    it.state, it.goneAt = "gone", C.Now() -- traded, mailed or destroyed; a later auction mail for it still counts
                end
                missing = missing - 1
            end
        end
    end
    -- Guild mats sold to a vendor.
    if merchantOpen then
        for id, m in pairs(g.mats) do
            local have = count(id)
            if m.lastCount and have < m.lastCount and m.n > 0 then
                local sold = math.min(m.n, math.floor((m.lastCount - have) * (m.frac or 1) + 0.5))
                m.n, m.sold = m.n - sold, (m.sold or 0) + sold * sellPrice(id)
            end
            m.lastCount = have
        end
    end
end

-- Auction sales: the "Auction successful" mail names the item and the money.
function GL.OnMail()
    if not (has(GetInboxNumItems) and has(GetInboxInvoiceInfo) and has(GetInboxHeaderInfo)) then return end
    local g = db()
    for i = 1, GetInboxNumItems() do
        local invoiceType, itemName, buyer, bid, _, deposit, consignment = GetInboxInvoiceInfo(i)
        local _, _, _, _, got = GetInboxHeaderInfo(i)
        if invoiceType == "seller" and itemName and not C.IsSecret(itemName) then
            local key = table.concat({ itemName, tostring(buyer), tostring(bid), tostring(deposit), tostring(consignment) }, "~")
            if not g.seenMail[key] then
                local net = (got and got > 0) and got or ((bid or 0) + (deposit or 0) - (consignment or 0))
                local matched = false
                for _, it in ipairs(g.items) do
                    if (it.state == "kept" or it.state == "gone") and it.name == itemName then
                        it.state, it.money = "sold", net
                        matched = true
                        break
                    end
                end
                if not matched then
                    for _, m in pairs(g.mats) do
                        if m.name == itemName and m.n > 0 then
                            m.sold = (m.sold or 0) + math.floor(net * (m.frac or 1))
                            m.n = math.max(0, m.n - 1) -- a sale of a stack still counts once; the share keeps it fair
                            matched = true
                            break
                        end
                    end
                end
                if matched then g.seenMail[key] = C.Now() end
            end
        end
    end
end

-- Disenchanting: watch which guild item disappears, and the mats that come out.
function GL.OnSpell(unit, spellId)
    if unit ~= "player" or spellId ~= DISENCHANT then return end
    deUntil, deWatch = C.Now() + 5, C.Now()
    C.After(1.5, GL.Reconcile)
end

-- Guild bank: gold you put in counts as paying it back.
local bankOpen, bankMoney = false, 0
function GL.OnBank(open)
    bankOpen = open
    bankMoney = money()
end
function GL.OnMoneyChanged()
    if not bankOpen then return end
    local now = money()
    if now < bankMoney then
        local g = db()
        g.paid[#g.paid + 1] = { at = C.Now(), money = bankMoney - now, how = "guild bank" }
        ns.Print("Logged " .. GL.Coin(bankMoney - now) .. " into the guild bank as guild loot paid back.")
    end
    bankMoney = now
end

-- Trading guild items to an enchanter and getting the mats back.
-- Items you trade away (that nobody won) are "out for disenchanting" with that person; what they trade
-- back becomes guild mats, and their items count as disenchanted. An item handed back as-is is yours again.
local tradeWith, tradeGive, tradeGet = nil, {}, {}
local function linkId(l) return l and C.ItemIdFromLink(l) end
function GL.OnTradeShow()
    tradeWith = UnitName and UnitName("NPC") or nil
    tradeGive, tradeGet = {}, {}
end
function GL.OnTradeChanged()
    if not (GetTradePlayerItemLink and GetTradeTargetItemLink) then return end
    tradeGive, tradeGet = {}, {}
    for i = 1, 6 do
        local give = GetTradePlayerItemLink(i)
        if give then local _, _, n = GetTradePlayerItemInfo(i); tradeGive[#tradeGive + 1] = { link = give, id = linkId(give), n = n or 1 } end
        local get = GetTradeTargetItemLink(i)
        if get then local name, _, n = GetTradeTargetItemInfo(i); tradeGet[#tradeGet + 1] = { link = get, id = linkId(get), n = n or 1, name = name } end
    end
end
function GL.OnTradeDone()
    local who = tradeWith and C.Norm(tradeWith)
    if not who then return end
    GL.Reconcile() -- won items are "awarded" first, so trading a winner their item isn't counted here
    local g = db()
    local out = 0
    for _, t in ipairs(tradeGive) do
        for _ = 1, t.n do
            for _, it in ipairs(g.items) do
                if it.id == t.id and (it.state == "kept" or (it.state == "gone" and C.Now() - (it.goneAt or 0) < 30)) then
                    it.state, it.to, it.outAt = "out", who, C.Now()
                    out = out + 1
                    break
                end
            end
        end
    end
    if out > 0 then ns.Print("Guild loot: " .. out .. " item" .. (out == 1 and "" or "s") .. " out with " .. who .. " to disenchant. Whatever they trade back counts as guild mats.") end
    local mats = 0
    for _, t in ipairs(tradeGet) do
        local back = false
        for _, it in ipairs(g.items) do
            if it.id == t.id and it.state == "out" and it.to == who then it.state, it.to = "kept", nil; back = true; break end
        end
        if not back then
            -- Anything else from someone holding guild items for disenchanting is what came out of them.
            local holding = false
            for _, it in ipairs(g.items) do if it.state == "out" and it.to == who then holding = true; break end end
            if holding or (g.matsFrom and g.matsFrom == who and C.Now() - (g.matsAt or 0) < 600) then
                local m = g.mats[t.id] or { name = t.name, n = 0, frac = 1, sold = 0 }
                m.name = t.name or m.name
                m.n = m.n + t.n
                g.mats[t.id] = m
                mats = mats + t.n
                C.After(1, function() local total = count(t.id); m.frac = total > 0 and math.min(1, m.n / total) or 1 end)
            end
        end
    end
    if mats > 0 then
        for _, it in ipairs(g.items) do if it.state == "out" and it.to == who then it.state = "disenchanted" end end
        g.matsFrom, g.matsAt = who, C.Now() -- a second trade-back for the rest still counts
        ns.Print("Guild loot: " .. mats .. " mat" .. (mats == 1 and "" or "s") .. " back from " .. who .. ", logged as guild mats.")
    end
    tradeWith, tradeGive, tradeGet = nil, {}, {}
end

function GL.OnMerchant(open)
    merchantOpen = open
    if open then for id, m in pairs(db().mats) do m.lastCount = count(id) end end
end

-- The report.
function GL.Totals()
    GL.Reconcile()
    local g = db()
    local t = { coin = 0, sales = 0, mats = 0, paid = 0, keptN = 0, nights = {} }
    for key, n in pairs(g.nights) do
        t.coin = t.coin + (n.coin or 0)
        t.nights[key] = { date = n.date, group = n.group, coin = n.coin or 0, items = {}, sales = 0 }
    end
    for _, it in ipairs(g.items) do
        local n = t.nights[it.night]
        if n then n.items[#n.items + 1] = it end
        if it.state == "sold" or it.state == "vendored" then
            t.sales = t.sales + (it.money or 0)
            if n then n.sales = n.sales + (it.money or 0) end
        elseif it.state == "kept" then t.keptN = t.keptN + 1 end
    end
    for _, m in pairs(g.mats) do t.mats = t.mats + (m.sold or 0) end
    for _, p in ipairs(g.paid) do t.paid = t.paid + (p.money or 0) end
    t.owed = t.coin + t.sales + t.mats
    return t
end

local LABEL = { out = "out to disenchant", kept = "in your bags", sold = "sold", vendored = "vendored", disenchanted = "disenchanted", gone = "traded/mailed",
    awarded = "won by", won = "you won it", equipped = "you equipped it" }
function GL.Show(all)
    local t = GL.Totals()
    local keys = {}
    for key in pairs(t.nights) do keys[#keys + 1] = key end
    table.sort(keys)
    if #keys == 0 then ns.Print("No guild loot logged yet. It starts with the next raid night you take attendance for.") return end
    for i = all and 1 or math.max(1, #keys - 3), #keys do
        local n = t.nights[keys[i]]
        ns.Print(("|cffCDB07C%s%s|r: coin %s, sold %s"):format(n.date or "?", n.group and n.group ~= "" and (" (" .. n.group .. ")") or "", GL.Coin(n.coin), GL.Coin(n.sales)))
        for _, it in ipairs(n.items) do
            if it.state ~= "awarded" and it.state ~= "won" then
                ns.Print("   " .. (it.link or it.name or ("item " .. it.id)) .. ": " .. (LABEL[it.state] or it.state) ..
                    ((it.state == "sold" or it.state == "vendored") and (" for " .. GL.Coin(it.money)) or ""))
            end
        end
    end
    local g = db()
    for _, m in pairs(g.mats) do
        if (m.n or 0) > 0 or (m.sold or 0) > 0 then ns.Print("   Guild mats: " .. (m.name or "?") .. " x" .. m.n .. " left" .. ((m.sold or 0) > 0 and (", sold " .. GL.Coin(m.sold)) or "")) end
    end
    ns.Print(("Total: coin %s + item sales %s + mat sales %s = |cffCDB07C%s|r. Paid to the guild bank: %s. |cffCDB07CStill owed: %s|r. Unsold items: %d.")
        :format(GL.Coin(t.coin), GL.Coin(t.sales), GL.Coin(t.mats), GL.Coin(t.owed), GL.Coin(t.paid), GL.Coin(math.max(0, t.owed - t.paid)), t.keptN))
    if not all and #keys > 4 then ns.Print("Showing the last 4 nights. /mdkp guildloot all for everything.") end
end

-- /mdkp guildloot paid 25g  (a payment made some other way)
function GL.Paid(text)
    local c = (tonumber(text:match("(%d+)%s*g")) or 0) * 10000 + (tonumber(text:match("(%d+)%s*s")) or 0) * 100 + (tonumber(text:match("(%d+)%s*c")) or 0)
    if c == 0 and tonumber(text) then c = tonumber(text) * 10000 end
    if c <= 0 then ns.Print("Like this: /mdkp guildloot paid 25g, or 25g 50s.") return end
    local g = db()
    g.paid[#g.paid + 1] = { at = C.Now(), money = c, how = "by hand" }
    ns.Print("Logged " .. GL.Coin(c) .. " paid back.")
end
