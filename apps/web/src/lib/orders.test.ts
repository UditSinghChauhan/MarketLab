import type { CommandResult, EventView, OrderView } from "@marketlab/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiRequestError, UnexpectedResponseError } from "./api";
import {
  cancelMessage,
  confirmation,
  describeEvent,
  isCommandResult,
  newClientOrderId,
  outcomeUnknown,
  rejectMessage,
  replayedMessage,
  retryIfHandingOver,
  sideLabel,
  statusLabel,
  typeLabel,
} from "./orders";

describe("client order ids", () => {
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("are version 4 UUIDs, also where crypto.randomUUID is missing (an insecure context)", () => {
    expect(newClientOrderId()).toMatch(UUID_V4);
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const ids = Array.from({ length: 50 }, () => newClientOrderId());
    for (const id of ids) expect(id).toMatch(UUID_V4);
    expect(new Set(ids).size).toBe(50);
  });

  it("count an order's outcome as unknown with no response or a 5xx, and known on a 4xx", () => {
    const status = (s: number) => new ApiRequestError(s, "x", "x", null);
    expect(outcomeUnknown(new TypeError("Failed to fetch"))).toBe(true);
    expect(outcomeUnknown(status(503))).toBe(true);
    expect(outcomeUnknown(status(500))).toBe(true);
    for (const s of [400, 401, 409, 422, 429]) expect(outcomeUnknown(status(s))).toBe(false);
  });

  it("count a success status with an unusable body as unknown, not as a handled order", () => {
    expect(outcomeUnknown(new UnexpectedResponseError(201))).toBe(true);
    expect(outcomeUnknown(new UnexpectedResponseError(200))).toBe(true);
  });

  it("count a handover refusal as known: it never reached the engine", () => {
    expect(outcomeUnknown(new ApiRequestError(503, "handing_over", "x", null, 2_000))).toBe(false);
    expect(outcomeUnknown(new ApiRequestError(503, "unavailable", "x", null, 2_000))).toBe(true);
  });
});

describe("retryIfHandingOver", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const refused = (retryAfterMs: number | null) =>
    new ApiRequestError(503, "handing_over", "moving", null, retryAfterMs);

  it("sends once more after Retry-After, and only once", async () => {
    vi.useFakeTimers();
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(refused(2_000))
      .mockResolvedValueOnce("placed");
    const result = retryIfHandingOver(send);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe("placed");
    expect(send).toHaveBeenCalledTimes(2);

    send.mockReset().mockRejectedValue(refused(0));
    const twice = expect(retryIfHandingOver(send)).rejects.toThrow("moving");
    await vi.advanceTimersByTimeAsync(0);
    await twice;
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("waits 2 seconds without a usable Retry-After, and at most 10", async () => {
    vi.useFakeTimers();
    for (const [retryAfterMs, waited] of [
      [null, 2_000],
      [60_000, 10_000],
    ] as const) {
      const send = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(refused(retryAfterMs))
        .mockResolvedValueOnce("placed");
      const result = retryIfHandingOver(send);
      await vi.advanceTimersByTimeAsync(waited - 1);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toBe("placed");
    }
  });

  it("does not retry anything else", async () => {
    for (const error of [
      new ApiRequestError(503, "unavailable", "x", null, 2_000),
      new ApiRequestError(429, "rate_limited", "x", null, null),
      new TypeError("Failed to fetch"),
    ]) {
      const send = vi.fn<() => Promise<string>>().mockRejectedValue(error);
      await expect(retryIfHandingOver(send)).rejects.toBe(error);
      expect(send).toHaveBeenCalledOnce();
    }
  });
});

describe("isCommandResult", () => {
  const result: CommandResult = {
    ok: true,
    orderId: "ord_1",
    rejectReason: null,
    events: [],
    timing: { receivedAt: 0, queueMs: 0, persistMs: 0, engineUs: 0 },
  };

  it("accepts placed, rejected and replayed results, with or without the order's view", () => {
    expect(isCommandResult(result)).toBe(true);
    expect(isCommandResult({ ...result, ok: false, orderId: null, rejectReason: "off_tick" })).toBe(
      true,
    );
    expect(isCommandResult({ ...result, replayed: true, order: null })).toBe(true);
    expect(isCommandResult({ ...result, replayed: true, order: { id: "ord_1" } })).toBe(true);
  });

  it("refuses an empty, unparsed or partial body", () => {
    for (const body of [null, undefined, "", "ok", [], {}, { ok: true }]) {
      expect(isCommandResult(body)).toBe(false);
    }
    expect(isCommandResult({ ok: true, orderId: "ord_1", rejectReason: null, timing: {} })).toBe(
      false,
    );
    expect(isCommandResult({ ...result, ok: "true" })).toBe(false);
    expect(isCommandResult({ ...result, orderId: 1 })).toBe(false);
    expect(isCommandResult({ ...result, replayed: false })).toBe(false);
    expect(isCommandResult({ ...result, order: "ord_1" })).toBe(false);
  });
});

describe("replayedMessage", () => {
  const replay = (overrides: Partial<CommandResult>): CommandResult => ({
    ok: true,
    orderId: "o1",
    rejectReason: null,
    events: [],
    timing: { receivedAt: 0, queueMs: 0, persistMs: 0, engineUs: 0 },
    replayed: true,
    ...overrides,
  });

  it("names the placed order's current status when its view came along", () => {
    expect(replayedMessage(replay({ order: order("filled", 10) }))).toBe(
      "Your earlier attempt already placed this order (filled). It wasn't placed twice.",
    );
  });

  it("still says the order was placed once when its view has left the order history", () => {
    // Accepted, but older than the account's last 200 orders: no view, no status.
    expect(replayedMessage(replay({ order: null }))).toBe(
      "Your earlier attempt already placed this order. It wasn't placed twice.",
    );
  });

  it("repeats the first attempt's rejection, never calling it placed", () => {
    const message = replayedMessage(
      replay({ ok: false, orderId: null, rejectReason: "insufficient_funds", order: null }),
    );
    expect(message).toBe("Not enough cash for this order.");
  });
});

const at = { seq: 1, at: 0 };
const accepted = (
  overrides: Partial<Extract<EventView, { type: "order.accepted" }>> = {},
): EventView => ({
  ...at,
  type: "order.accepted",
  orderId: "o1",
  symbol: "ORBT",
  side: "buy",
  orderType: "limit",
  qty: 10,
  price: "1250.00",
  stopPrice: null,
  ...overrides,
});
const trade = (qty: number, buyOrderId = "o1", sellOrderId = "o2"): EventView => ({
  ...at,
  type: "trade",
  symbol: "ORBT",
  price: "1250.05",
  qty,
  buyOrderId,
  sellOrderId,
  aggressor: "buy",
});
const order = (status: OrderView["status"], filled: number): OrderView => ({
  id: "o1",
  symbol: "ORBT",
  side: "buy",
  type: "limit",
  qty: 10,
  filled,
  remaining: 10 - filled,
  price: "1250.00",
  stopPrice: null,
  avgFillPrice: null,
  status,
  reason: null,
  createdAt: 0,
  updatedAt: 0,
});

describe("reason messages", () => {
  it("explains known reasons and falls back for unknown or missing ones", () => {
    expect(rejectMessage("off_tick")).toBe(
      "Prices move in steps of ₹0.05. Round the price to the nearest step.",
    );
    expect(rejectMessage("something_new")).toBe("The exchange rejected this order.");
    expect(rejectMessage(null)).toBe("The exchange rejected this order.");
    expect(cancelMessage("self_trade")).toBe("Cancelled to avoid trading with your own order");
    expect(cancelMessage("something_new")).toBe("Cancelled");
    expect(cancelMessage(null)).toBe("Cancelled");
  });
});

describe("labels", () => {
  it("names sides and order types", () => {
    expect([sideLabel("buy"), sideLabel("sell")]).toEqual(["Buy", "Sell"]);
    expect([typeLabel("market"), typeLabel("limit"), typeLabel("stop")]).toEqual([
      "Market",
      "Limit",
      "Stop",
    ]);
  });

  it("tells a partly filled order from an untouched one", () => {
    expect(statusLabel(order("pending_stop", 0))).toBe("Waiting for stop");
    expect(statusLabel(order("resting", 0))).toBe("In the book");
    expect(statusLabel(order("resting", 4))).toBe("Partly filled");
    expect(statusLabel(order("filled", 10))).toBe("Filled");
    expect(statusLabel(order("cancelled", 0))).toBe("Cancelled");
    expect(statusLabel(order("cancelled", 4))).toBe("Partly filled, rest cancelled");
  });
});

describe("describeEvent", () => {
  it("describes an accepted order with its limit price, its stop price, or neither", () => {
    expect(describeEvent(accepted(), "o1")).toEqual({
      title: "Accepted",
      detail: "Buy 10 ORBT, limit at ₹1,250.00. Funds reserved.",
    });
    expect(
      describeEvent(
        accepted({ side: "sell", orderType: "stop", price: null, stopPrice: "1200.00" }),
        "o1",
      ).detail,
    ).toBe("Sell 10 ORBT, stop, stop ₹1,200.00. Funds reserved.");
    expect(
      describeEvent(accepted({ orderType: "market", price: null, qty: 1500 }), "o1").detail,
    ).toBe("Buy 1,500 ORBT, market. Funds reserved.");
  });

  it("describes a trade from this order's side and names the counterparty order", () => {
    expect(describeEvent(trade(4, "o1", "o2"), "o1")).toEqual({
      title: "Matched",
      detail: "4 bought at ₹1,250.05 against o2.",
    });
    expect(describeEvent(trade(4, "o9", "o1"), "o1").detail).toBe(
      "4 sold at ₹1,250.05 against o9.",
    );
  });

  it("describes rejection, resting, fill, cancellation and a triggered stop", () => {
    const events: [EventView, string, string][] = [
      [
        { ...at, type: "order.rejected", reason: "insufficient_funds" },
        "Rejected",
        "Not enough cash for this order.",
      ],
      [
        { ...at, type: "order.rested", orderId: "o1", price: "1250.00", remaining: 6 },
        "Resting in the book",
        "6 waiting at ₹1,250.00, behind earlier orders at that price.",
      ],
      [{ ...at, type: "order.filled", orderId: "o1" }, "Filled", "Nothing left to trade."],
      [
        { ...at, type: "order.cancelled", orderId: "o1", remaining: 6, reason: "user" },
        "Cancelled",
        "Cancelled by you. 6 unfilled.",
      ],
      [
        { ...at, type: "stop.triggered", orderId: "o1", lastPrice: "1199.95" },
        "Stop triggered",
        "Last trade reached ₹1,199.95; now executing as a market order.",
      ],
    ];
    for (const [event, title, detail] of events) {
      expect(describeEvent(event, "o1")).toEqual({ title, detail });
    }
  });
});

describe("confirmation", () => {
  it("sums the fills of an order that traded", () => {
    expect(confirmation([accepted(), trade(4), trade(6)])).toBe("Bought 10 ORBT");
    expect(confirmation([accepted({ side: "sell" }), trade(3, "o2", "o1")])).toBe("Sold 3 ORBT");
  });

  it("confirms a resting limit or a waiting stop", () => {
    expect(confirmation([accepted()])).toBe("Limit order placed for ORBT");
    expect(confirmation([accepted({ orderType: "stop", price: null, stopPrice: "1.00" })])).toBe(
      "Stop order placed for ORBT",
    );
  });

  it("has nothing to say without an accepted order", () => {
    expect(confirmation([])).toBeNull();
    expect(confirmation([{ ...at, type: "order.rejected", reason: "off_tick" }])).toBeNull();
  });
});
