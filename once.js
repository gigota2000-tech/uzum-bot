// Разовая проверка для GitHub Actions: один проход и выход.
// 1) подтверждает новые заказы, если есть место в нужных пунктах (CONFIRM=1)
// 2) создаёт накладную для заказов "в сборке" в первом подходящем пункте (CREATE_INVOICE=1)
import { createHash } from "node:crypto";

const BASE = "https://api-seller.uzum.uz/api/seller-openapi";
const TOKEN = process.env.UZUM_TOKEN;
const CONFIRM = process.env.CONFIRM === "1";
const CREATE_INVOICE = process.env.CREATE_INVOICE === "1";
const MAX_CONFIRM = Number(process.env.MAX_CONFIRM || 1);
const SELLER_ID = process.env.SELLER_ID || "";
const MAX_SLOT_PRICE = Number(process.env.MAX_SLOT_PRICE || 0); // не берём слоты дороже (цена за заказ)
const QUIET = process.env.QUIET !== "0"; // по умолчанию в журнале нет номеров заказов и адресов
const shopIds = (process.env.UZUM_SHOP_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

if (!TOKEN) { console.log("Не задан UZUM_TOKEN"); process.exit(1); }
if (!shopIds.length) { console.log("Не задан UZUM_SHOP_IDS"); process.exit(1); }

// Пункты приёма по порядку важности: берём первый, где есть место.
const PRIORITY = [
  { name: "Chilonzor, 25 mavze, 20 uy", all: [/chilonzor/, /25\D{0,4}mavze/, /\b20\s*uy/] },
  { name: "Uchtepa, 25 kvartal, Lutfiy 35a", all: [/25\s*-?\s*kvartal/, /lutfiy/, /\b35\s*a/] },
  { name: "Uchtepa, 24 kvartal, Lutfiy 14 (Vatan)", all: [/24\s*-?\s*kvartal/, /lutfiy/, /\b14\s*uy/] },
  { name: "Uchtepa, Lutfiy 57a", all: [/lutfiy/, /\b57\s*a/] },
];
const norm = (s) =>
  String(s || "").toLowerCase().replace(/\u0430/g, "a").replace(/[’‘`ʻʼ]/g, "'");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const hide = (v) => (QUIET ? "(скрыт)" : v);

async function fetchRetry(url, opts) {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, opts);
    if (res.status !== 429) return res;
    await sleep(1000 * (i + 1));
  }
  return fetch(url, opts);
}

const headers = { Authorization: TOKEN, Accept: "application/json", "Accept-Language": "uz" };
let left = null;

async function get(path, query = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === "") continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  const res = await fetchRetry(url, { headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  left = res.headers.get("x-ratelimit-remaining-per-day") ?? left;
  return { status: res.status, json, text };
}

async function post(path, body) {
  const res = await fetchRetry(BASE + path, {
    method: "POST",
    headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

function errText(r) {
  const list = r.json?.errors;
  if (!Array.isArray(list) || !list.length) return r.text.slice(0, 200).replace(/\d{5,}/g, "…");
  return list
    .slice(0, 3)
    .map((e) => {
      let extra = "";
      try {
        if (e.payload && Object.keys(e.payload).length)
          extra = " " + JSON.stringify(e.payload).replace(/\d{5,}/g, "…").slice(0, 300);
      } catch {}
      return `${e.code || ""} ${e.message || ""}${extra}`.trim();
    })
    .join(" | ");
}

async function ordersByStatus(status) {
  const all = [];
  for (let page = 0; page < 10; page++) {
    const r = await get("/v2/fbs/orders", { shopIds, status, scheme: "FBS", page, size: 50 });
    if (r.status !== 200) throw new Error(`orders ${status}: HTTP ${r.status} ${errText(r)}`);
    const orders = r.json?.payload?.orders ?? [];
    all.push(...orders);
    if (orders.length < 50) break;
  }
  return all;
}

async function pointsFor(ids) {
  const r = await get("/v1/fbs/invoice/dop/drop-off-points", { customerOrderIds: ids });
  if (r.status !== 200) return { error: `HTTP ${r.status} ${errText(r)}` };
  return { points: r.json?.payload?.dropOffPoints ?? [] };
}

function pickPoint(points) {
  for (let i = 0; i < PRIORITY.length; i++) {
    const hit = points.find((p) => PRIORITY[i].all.every((re) => re.test(norm(p.address))));
    if (hit) return { rank: i + 1, name: PRIORITY[i].name, point: hit };
  }
  return null;
}

let confirmedCount = 0;
async function confirmOrders(list) {
  for (const o of list) {
    if (confirmedCount >= MAX_CONFIRM) {
      log(`Достигнут предел подтверждений за запуск (${MAX_CONFIRM}).`);
      return;
    }
    const r = await post(`/v1/fbs/order/${o.id}/confirm`);
    if (r.status === 200) {
      confirmedCount++;
      log(`ПОДТВЕРЖДЁН заказ ${hide(o.id)}${o.identifierRequired ? " (нужны идентификаторы товаров)" : ""}`);
    } else {
      log(`Заказ ${hide(o.id)} не подтверждён: HTTP ${r.status} ${errText(r)}`);
    }
  }
}

async function confirmPart() {
  const orders = await ordersByStatus("CREATED");
  orders.sort((a, b) => new Date(a.acceptUntil) - new Date(b.acceptUntil));
  if (!orders.length) {
    log("Новых заказов нет.");
    return;
  }
  log(`Новых заказов: ${orders.length}`);
  const ids = orders.map((o) => o.id);
  const all = await pointsFor(ids);
  const pick = all.error ? null : pickPoint(all.points);
  if (all.error) log("Пункты приёма для всех заказов сразу: ошибка:", all.error);

  if (pick) {
    log(`Можно принять все. Пункт №${pick.rank}: ${pick.name}`);
    if (CONFIRM) await confirmOrders(orders);
  } else {
    log("Для всех сразу в нужных пунктах места нет. Проверяю по одному (до 5 самых срочных).");
    for (const o of orders.slice(0, 5)) {
      const one = await pointsFor([o.id]);
      if (one.error) { log(`Заказ ${hide(o.id)}: ошибка: ${one.error}`); continue; }
      const p1 = one.points.length ? pickPoint(one.points) : null;
      if (p1) {
        log(`Заказ ${hide(o.id)}: место есть. Пункт №${p1.rank}: ${p1.name}`);
        if (CONFIRM) await confirmOrders([o]);
      } else {
        log(`Заказ ${hide(o.id)}: в нужных пунктах места нет`);
      }
    }
  }
}

// Создание накладной для заказов "в сборке" без накладной
async function invoicePart() {
  const packing = (await ordersByStatus("PACKING")).filter((o) => !o.invoiceNumber);
  if (!packing.length) {
    log("Заказов в сборке без накладной нет.");
    return;
  }
  packing.sort((a, b) => new Date(a.deliverUntil) - new Date(b.deliverUntil));
  log(`Заказов в сборке без накладной: ${packing.length}`);

  let ids = packing.map((o) => o.id);
  let pick = null;
  const all = await pointsFor(ids);
  if (!all.error) pick = pickPoint(all.points);
  if (!pick) {
    // пробуем самый срочный заказ отдельно
    const first = packing[0];
    const one = await pointsFor([first.id]);
    if (!one.error) pick = pickPoint(one.points);
    ids = [first.id];
  }
  if (!pick) {
    log("Для накладной в нужных пунктах места нет.");
    return;
  }
  log(`Пункт для накладной: №${pick.rank} ${pick.name}`);
  const dopId = pick.point.uuid;

  const ts = await get("/v1/fbs/invoice/dop/time-slot", { dopId, sellerOrderIds: ids });
  if (ts.status !== 200) {
    log(`Тайм-слоты: ошибка HTTP ${ts.status} ${errText(ts)}`);
    return;
  }
  const slots = ts.json?.payload?.timeSlots ?? [];
  if (!slots.length) {
    log("Свободных тайм-слотов нет.");
    return;
  }
  log(`Тайм-слотов: ${slots.length}`);
  const need = ids.length;
  const price = (x) => Number(x.acceptancePricePerOrder ?? 0) || 0;
  const usable = slots.filter(
    (x) => (x.uuid ?? x.id) && (x.remainingCapacity === undefined || Number(x.remainingCapacity) >= need)
  );
  if (!usable.length) {
    log("Нет слотов с достаточной свободной вместимостью.");
    return;
  }
  // сначала самый дешёвый, потом не прайм-тайм, потом самый поздний
  usable.sort(
    (a, b) =>
      price(a) - price(b) ||
      Number(!!a.acceptancePrimetime) - Number(!!b.acceptancePrimetime) ||
      new Date(b.timeFrom) - new Date(a.timeFrom)
  );
  const slot = usable[0];
  log(
    `Выбран слот: свободно ${slot.remainingCapacity}/${slot.capacity}, цена за заказ ${slot.acceptancePricePerOrder}, ` +
      `итого ${slot.acceptancePriceTotal}, прайм-тайм: ${slot.acceptancePrimetime}`
  );
  if (price(slot) > MAX_SLOT_PRICE) {
    log(`Самый дешёвый слот платный (${price(slot)} за заказ, допустимо ${MAX_SLOT_PRICE}). Накладную не создаю.`);
    return;
  }
  const timeSlotUuid = slot.uuid ?? slot.id;

  let sellerId = SELLER_ID ? Number(SELLER_ID) : undefined;
  if (!sellerId) {
    const s = await get("/v1/shops");
    const raw = s.json?.payload ?? s.json;
    const arr = Array.isArray(raw) ? raw : [];
    if (arr[0]) {
      log(`Поля магазина: ${Object.keys(arr[0]).join(", ")}`);
      sellerId = arr[0].sellerId ?? undefined;
    }
  }

  const body = {
    orderIds: ids,
    dropOffPointUuid: dopId,
    idempotencyKey: createHash("sha1").update(ids.join(",") + dopId).digest("hex"),
  };
  if (timeSlotUuid) body.timeSlotUuid = timeSlotUuid;
  if (sellerId) body.sellerId = sellerId;
  log(`Создаю накладную. Поля запроса: ${Object.keys(body).join(", ")}`);

  const r = await post("/v1/fbs/invoice", body);
  if (r.status === 200) {
    const num = r.json?.payload?.number ?? r.json?.payload?.id;
    log(`НАКЛАДНАЯ СОЗДАНА, заказов: ${ids.length}, номер: ${hide(num)}`);
  } else {
    log(`Накладная не создана: HTTP ${r.status} ${errText(r)}`);
  }
}

log(`Режим: подтверждение ${CONFIRM ? "ВКЛ (макс. " + MAX_CONFIRM + ")" : "выкл"}, накладные ${CREATE_INVOICE ? "ВКЛ" : "выкл"}`);
await confirmPart();
if (CREATE_INVOICE) await invoicePart();
if (left != null) log("Осталось запросов на сегодня:", left);
