-- Trading awarded items. If an item can't be handed over with master loot (winner out of range,
-- bags full, or it was already in your bags), it goes on a "to trade" list. When you open a trade
-- with the winner, it's put in the trade window for you. You still click Trade yourself.
local addonName, ns = ...
local C, D = ns.C, ns.D
local T = {}
ns.T = T

local placed = {} -- items put in the current trade window

local function list()
    D.db.trades = D.db.trades or {}
    return D.db.trades
end

local function firstWord(name) return ((C.Key(name) or ""):match("^(%S+)")) end

-- Someone won something that's still in your bags (or will be once you loot it).
function T.Add(itemId, link, winner)
    if not itemId then return end
    table.insert(list(), { itemId = itemId, link = link, winner = winner, at = C.Now() })
    ns.Print((link or "The item") .. " goes to " .. winner .. " by trade. Open a trade with them and it goes in on its own.")
end

-- Trades for the person in the trade window. The game may only give a first name, so match on that too.
local function forPartner()
    local partner = C.TradePartner()
    if not partner then return {} end
    local full, first = C.Key(partner), firstWord(partner)
    local out = {}
    for i, t in ipairs(list()) do
        local w = C.Key(t.winner)
        if w == full or (not full:find(" ") and firstWord(t.winner) == first) then out[#out + 1] = i end
    end
    return out
end

function T.OnTradeShow()
    placed = {}
    local idx = forPartner()
    if #idx == 0 then return end
    -- A moment's wait: the trade window has to finish opening before items can go in.
    C.After(0.3, function()
        local used = {}
        for _, i in ipairs(idx) do
            local t = list()[i]
            local bag, slot = C.FindInBags(t.itemId, used)
            if bag then
                used[bag .. ":" .. slot] = true
                if C.PutInTrade(bag, slot) then placed[#placed + 1] = t
                else ns.Print("The trade window is full. Trade the rest in a second trade.") break end
            else
                ns.Print("Couldn't find " .. (t.link or "an item") .. " for " .. t.winner .. " in your bags. Loot it first, then trade again.")
            end
        end
    end)
end

-- When the trade goes through, those items are off the list.
function T.OnTradeDone()
    if #placed == 0 then return end
    local keep = {}
    for _, t in ipairs(list()) do
        local gone = false
        for _, p in ipairs(placed) do if p == t then gone = true end end
        if not gone then keep[#keep + 1] = t end
    end
    D.db.trades = keep
    ns.Print("Traded. " .. (#keep > 0 and (#keep .. " item(s) still to trade: /mdkp trades.") or "Nothing left to trade."))
    placed = {}
end

function T.OnTradeClosed() C.After(1, function() placed = {} end) end

function T.Show()
    local l = list()
    if #l == 0 then ns.Print("Nothing waiting to be traded.") return end
    ns.Print("Waiting to be traded:")
    for _, t in ipairs(l) do ns.Print("  " .. (t.link or ("item " .. t.itemId)) .. " to " .. t.winner) end
end

function T.Clear() D.db.trades = {} ns.Print("Cleared the to-trade list.") end
