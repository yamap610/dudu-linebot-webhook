const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getUpcomingBills, getTodoReminders, shouldRemindTodo, getAnniversaryReminders,
  getAccumulatedBillNotices, buildMorningMessage, buildMorningFlexMessage, createMorningMessage, pushLine,
} = require('../lib/morning-push');

function bill(name, dueDate, price = 100, paused = false, id = name) {
  return { id, properties: {
    名稱: { type: 'title', title: [{ plain_text: name }] },
    下次繳費: { formula: { type: 'string', string: dueDate } },
    價格: { number: price },
    繳費週期: { select: { name: '月' } },
    暫停訂閱: { checkbox: paused },
  } };
}

function accumulatedBill(price, dueDate = '', id = 'fet-id') {
  const page = bill('電信費_遠傳', '', price, false, id);
  page.properties['累積計費'] = { checkbox: true };
  page.properties['累積門檻'] = { number: 1000 };
  page.properties['本期繳費期限'] = { date: dueDate ? { start: dueDate } : null };
  return page;
}

function billMonth(paymentId, month, amount, status = '累積中') {
  return { id: `${paymentId}-${month}`, properties: {
    項目: { type: 'title', title: [{ plain_text: `遠傳 ${month}` }] },
    帳單月份: { rich_text: [{ plain_text: month }] },
    金額: { number: amount },
    狀態: { select: { name: status } },
    支出項目: { relation: [{ id: paymentId }] },
  } };
}

test('待繳包含逾期與未來 3 天，排除較晚及暫停項目', async () => {
  const notion = { queryAll: async () => [
    bill('已過期', '2026-07-13'), bill('今天', '2026-07-14'),
    bill('三天內', '2026-07-17'), bill('第四天', '2026-07-18'),
    bill('已暫停', '2026-07-15', 100, true),
  ] };
  const result = await getUpcomingBills(notion, 'db', '2026-07-14');
  assert.deepEqual(result.map((item) => item.name), ['已過期', '今天', '三天內']);
});

test('正式帳單未達 1000 元仍列入每日待繳提醒', async () => {
  const under = bill('電信費_遠傳', '2026-07-15', 841);
  under.properties['累積計費'] = { checkbox: true };
  under.properties['累積門檻'] = { number: 1000 };
  under.properties['本期繳費期限'] = { date: { start: '2026-07-15' } };
  const reached = bill('電信費_遠傳（二）', '2026-07-15', 1440);
  reached.properties['累積計費'] = { checkbox: true };
  reached.properties['累積門檻'] = { number: 1000 };
  reached.properties['本期繳費期限'] = { date: { start: '2026-07-15' } };
  const notion = { queryAll: async () => [under, reached] };
  const result = await getUpcomingBills(notion, 'db', '2026-07-14');
  assert.deepEqual(result.map((item) => item.price), [841, 1440]);
});

test('最後一期以明確期限計算提醒，無視已逾期的週期公式', async () => {
  const finalBill = bill('電信費_台灣大哥大', '2026-11-08', 689);
  finalBill.properties['準備取消'] = { checkbox: true };
  finalBill.properties['本期繳費期限'] = { date: { start: '2026-12-09' } };
  const notion = { queryAll: async () => [finalBill] };
  assert.deepEqual(await getUpcomingBills(notion, 'db', '2026-12-01'), []);
  const [reminder] = await getUpcomingBills(notion, 'db', '2026-12-06');
  assert.equal(reminder.dueDate, '2026-12-09');
  assert.equal(reminder.price, 689);
});

test('情境 a：累積 242、門檻 1000、沒有期限，不發任何提醒', async () => {
  const notion = { queryAll: async (dbId) => (dbId === 'bill-db' ? [accumulatedBill(242)] : []) };
  const config = { billDbId: 'bill-db', billMonthsDbId: 'months-db' };
  assert.deepEqual(await getUpcomingBills(notion, config, '2026-11-16'), []);
  assert.deepEqual(await getAccumulatedBillNotices(notion, config, '2026-11-16'), []);
});

test('情境 b：累積 1042、門檻 1000、沒有期限，只在週一溫和提醒一次', async () => {
  const months = [billMonth('fet-id', '2026/10', 242), billMonth('fet-id', '2026/11', 800)];
  const notion = { queryAll: async (dbId) => (dbId === 'bill-db' ? [accumulatedBill(1042)] : months) };
  const config = { billDbId: 'bill-db', billMonthsDbId: 'months-db' };
  assert.deepEqual(await getUpcomingBills(notion, config, '2026-11-16'), []);
  const monday = await getAccumulatedBillNotices(notion, config, '2026-11-16');
  assert.equal(monday.length, 1);
  assert.deepEqual(monday[0].months, [
    { month: '2026/10', amount: 242 },
    { month: '2026/11', amount: 800 },
  ]);
  assert.deepEqual(await getAccumulatedBillNotices(notion, config, '2026-11-17'), []);
  assert.deepEqual(await getAccumulatedBillNotices(notion, config, '2026-11-16', false), []);
  const text = buildMorningMessage({ today: '2026-11-16', accumulatedBillNotices: monday });
  assert.match(text, /遠傳累積已達 NT\$1,042/);
  assert.match(text, /收到帳單後請到 App 登記應繳金額和期限/);
  assert.match(text, /2026\/10 NT\$242[\s\S]*2026\/11 NT\$800[\s\S]*合計 NT\$1,042/);
});

test('正式應繳金額與暫記合計不同時，提醒分別列出', async () => {
  const months = [
    billMonth('fet-id', '2026/11', 242), billMonth('fet-id', '2026/12', 615), billMonth('fet-id', '2027/01', 599),
  ];
  const statement = accumulatedBill(859, '2026-12-23');
  statement.properties['金額帳期'] = { rich_text: [{ plain_text: '本期:2026/11、2026/12' }] };
  const notion = { queryAll: async (dbId) => (dbId === 'bill-db'
    ? [statement]
    : months) };
  const bills = await getUpcomingBills(notion, {
    billDbId: 'bill-db', billMonthsDbId: 'months-db',
  }, '2026-12-20');
  assert.equal(bills.length, 1);
  const text = buildMorningMessage({ today: '2026-12-20', bills });
  assert.match(text, /3 天後到期/);
  assert.match(text, /2026\/11 NT\$242[\s\S]*2026\/12 NT\$615[\s\S]*暫記合計 NT\$857[\s\S]*應繳 NT\$859/);
  assert.doesNotMatch(text, /2027\/01|599/);
});

test('情境 d：一般帳單維持原本 3 天內提醒行為', async () => {
  const notion = { queryAll: async () => [bill('一般帳單', '2026-11-19', 500)] };
  const bills = await getUpcomingBills(notion, { billDbId: 'bill-db' }, '2026-11-16');
  assert.deepEqual(bills.map((item) => item.name), ['一般帳單']);
  assert.equal(bills[0].months, undefined);
});

test('本期已提早繳費時不再發送待繳提醒', async () => {
  const calls = [];
  const notion = { queryAll: async (dbId, query) => {
    calls.push({ dbId, query });
    if (dbId === 'bill-db') return [bill('信用卡費_聯邦', '2026-11-01', 30000, false, 'federal-id')];
    if (dbId === 'history-db') return [{ id: 'payment-id' }];
    return [];
  } };
  const result = await getUpcomingBills(notion, {
    billDbId: 'bill-db', billHistoryDbId: 'history-db',
  }, '2026-10-30');
  assert.deepEqual(result, []);
  const historyQuery = calls.find((call) => call.dbId === 'history-db').query;
  assert.deepEqual(historyQuery.filter.and, [
    { property: '產品', relation: { contains: 'federal-id' } },
    { property: '對應繳費期限', date: { equals: '2026-11-01' } },
  ]);
});

test('舊繳費紀錄沒有對應期限時使用合法的第二次 Notion 查詢', async () => {
  const historyQueries = [];
  const notion = { queryAll: async (dbId, query) => {
    if (dbId === 'bill-db') return [bill('信用卡費_聯邦', '2026-11-01', 30000, false, 'federal-id')];
    historyQueries.push(query);
    return historyQueries.length === 2 ? [{ id: 'legacy-payment' }] : [];
  } };
  const result = await getUpcomingBills(notion, {
    billDbId: 'bill-db', billHistoryDbId: 'history-db',
  }, '2026-10-30');
  assert.deepEqual(result, []);
  assert.equal(historyQueries.length, 2);
  assert.deepEqual(historyQueries[1].filter.and, [
    { property: '產品', relation: { contains: 'federal-id' } },
    { property: '對應繳費期限', date: { is_empty: true } },
    { property: '繳費日期', date: { on_or_after: '2026-10-02' } },
    { property: '繳費日期', date: { on_or_before: '2026-10-30' } },
  ]);
});

test('只有上期繳費紀錄時仍保留本期提醒', async () => {
  const notion = { queryAll: async (dbId) => (
    dbId === 'bill-db'
      ? [bill('信用卡費_聯邦', '2026-11-01', 30000, false, 'federal-id')]
      : []
  ) };
  const result = await getUpcomingBills(notion, {
    billDbId: 'bill-db', billHistoryDbId: 'history-db',
  }, '2026-10-30');
  assert.deepEqual(result.map((item) => item.name), ['信用卡費_聯邦']);
});

test('每日提醒會標示帳單逾期天數', () => {
  const message = buildMorningMessage({
    today: '2026-07-14',
    events: [],
    bills: [{ name: '電信費', dueDate: '2026-07-11', price: 1029 }],
  });
  assert.match(message, /待繳提醒｜逾期／3 天內/);
  assert.match(message, /💳 電信費（逾期 3 天） \$1,029/);
});

test('行程與待繳合併為一則早安訊息', () => {
  const message = buildMorningMessage({
    today: '2026-07-14',
    events: [{ summary: '看牙醫', start: { dateTime: '2026-07-14T09:00:00+08:00' }, end: { dateTime: '2026-07-14T10:00:00+08:00' } }],
    bills: [{ name: '網路費', dueDate: '2026-07-16', price: 999 }],
  });
  assert.match(message, /今日小叮嚀/);
  assert.match(message, /【 行程 】/);
  assert.match(message, /看牙醫/);
  assert.match(message, /待繳提醒/);
  assert.match(message, /🗓️ 其他｜09:00–10:00 看牙醫/);
  assert.match(message, /💳 網路費（2 天後到期） \$999/);
  assert.doesNotMatch(message, /•|・/);
  assert.doesNotMatch(message, /▪️/);
});

test('每日提醒同時顯示宜蘭市住家與台北市上班地天氣', () => {
  const message = buildMorningMessage({
    today: '2026-07-14',
    events: [{ summary: '上班', eventLabelName: '🐴 馬丁活動', start: { date: '2026-07-14' } }],
    weather: {
      lines: ['宜蘭市 25–31°C｜降雨 60%', '台北市 27–34°C｜多雲'],
      reminders: ['☂️ 今天容易下雨，出門記得帶傘喔！'],
    },
  });
  assert.match(message, /宜蘭市 25–31°C｜降雨 60%\n台北市 27–34°C｜多雲/);
  assert.equal((message.match(/出門記得帶傘/g) || []).length, 1);
});

test('月曆的其他標籤使用星號分類', () => {
  const message = buildMorningMessage({
    today: '2026-07-14',
    events: [{ summary: '整理照片', eventLabelName: '⭐ 其他', start: { date: '2026-07-14' } }],
  });
  assert.match(message, /⭐ 其他｜整天 整理照片/);
});

test('沒有行程與待繳時不推播', () => {
  assert.equal(buildMorningMessage({ today: '2026-07-14', events: [], bills: [] }), null);
});

test('紀念日依每年重複與 LINE 提醒開關篩選', async () => {
  const anniversary = (name, date, type, repeatsYearly = true, lineReminder = true) => ({ properties: {
    名稱: { type: 'title', title: [{ plain_text: name }] },
    日期: { date: { start: date } },
    類型: { select: { name: type } },
    每年重複: { checkbox: repeatsYearly },
    'Line Bot 提醒': { checkbox: lineReminder },
  } });
  const notion = { queryAll: async () => [
    anniversary('嘟嘟生日', '2024-09-18', '生日'),
    anniversary('結婚紀念日', '2023-09-18', '紀念日'),
    anniversary('一次活動', '2026-09-18', '其他', false),
    anniversary('不同日期', '2024-09-19', '生日'),
    anniversary('不要提醒', '2024-09-18', '生日', true, false),
    { properties: {
      名稱: { type: 'title', title: [{ plain_text: '朋友生日' }] },
      日期: { date: null }, 月日: { rich_text: [{ plain_text: '09-18' }] },
      年份未知: { checkbox: true }, 類型: { select: { name: '生日' } },
      每年重複: { checkbox: true }, 'Line Bot 提醒': { checkbox: true },
    } },
  ] };
  const result = await getAnniversaryReminders(notion, 'anniversary-db', '2026-09-18');
  assert.deepEqual(result.map((item) => item.name), ['嘟嘟生日', '結婚紀念日', '一次活動', '朋友生日']);

  const message = buildMorningMessage({ today: '2026-09-18', anniversaries: result });
  assert.match(message, /【 今日紀念日 】/);
  assert.match(message, /🎂 嘟嘟生日（2 歲）/);
  assert.match(message, /💞 結婚紀念日（3 週年）/);
  assert.match(message, /⭐ 一次活動/);
  assert.match(message, /🎂 朋友生日/);
  assert.doesNotMatch(message, /朋友生日（\d+ 歲）/);
});

test('明日預告顯示明日紀念日', async () => {
  const notion = { queryAll: async (dbId) => (dbId === 'anniversary-db' ? [{ properties: {
    名稱: { type: 'title', title: [{ plain_text: '家庭日' }] },
    日期: { date: { start: '2020-07-19' } },
    類型: { select: { name: '紀念日' } },
    每年重複: { checkbox: true },
    'Line Bot 提醒': { checkbox: true },
  } }] : []) };
  const message = await createMorningMessage({
    notion,
    config: { anniversaryDbId: 'anniversary-db' },
    now: new Date('2026-07-18T13:00:00Z'),
    calendarClient: { listEvents: async () => [] },
    weatherData: null,
    dayOffset: 1,
  });
  assert.match(JSON.stringify(message), /明日紀念日/);
  assert.match(JSON.stringify(message), /💞 家庭日（6 週年）/);
});

test('每日提醒有資料才顯示效期、耗材與保固區塊', () => {
  const message = buildMorningMessage({
    today: '2026-07-14',
    expiries: [
      { name: '豆腐', type: '效期', reminderDays: 5, daysRemaining: -2 },
      { name: '牛奶', type: '效期', reminderDays: 5, daysRemaining: 0 },
      { name: '濾芯', type: '耗材', reminderDays: 7, daysRemaining: 6 },
      { name: '吸塵器', type: '保固', reminderDays: 30, daysRemaining: 20 },
    ],
  });
  assert.match(message, /【 期限提醒 】/);
  assert.match(message, /⌛ 豆腐（效期・已過期 2 天）/);
  assert.match(message, /⌛ 牛奶（效期・今天到期）/);
  assert.match(message, /🔄 濾芯（耗材・剩 6 天）/);
  assert.match(message, /🛡️ 吸塵器（保固・剩 20 天）/);

  const withoutExpiry = buildMorningMessage({
    today: '2026-07-14',
    events: [{ summary: '看牙醫', start: { date: '2026-07-14' }, end: { date: '2026-07-15' } }],
  });
  assert.doesNotMatch(withoutExpiry, /期限提醒|目前沒有需要注意的期限項目/);
});

test('待辦依優先級在指定日期提醒', () => {
  assert.equal(shouldRemindTodo('急', '2026-08-01', '2026-07-29'), true);
  assert.equal(shouldRemindTodo('急', '2026-08-01', '2026-07-30'), false);
  assert.equal(shouldRemindTodo('中', '2026-08-01', '2026-07-31'), true);
  assert.equal(shouldRemindTodo('緩', '2026-08-01', '2026-07-31'), false);
  assert.equal(shouldRemindTodo('緩', '2026-08-01', '2026-08-01'), true);
  assert.equal(shouldRemindTodo('急', '2026-08-01', '2026-08-02'), true);
  assert.equal(shouldRemindTodo('中', '2026-08-01', '2026-08-02'), true);
  assert.equal(shouldRemindTodo('緩', '2026-08-01', '2026-08-02'), true);
  assert.equal(shouldRemindTodo('急', '', '2026-08-01'), true);
  assert.equal(shouldRemindTodo('中', '', '2026-08-01'), false);
});

test('只取得未完成且今天需要提醒的待辦待買', async () => {
  const todo = (name, priority, date, type = '✅ 待辦事項') => ({ properties: {
    項目名稱: { type: 'title', title: [{ plain_text: name }] },
    屬性: { select: { name: type } },
    優先級: { select: { name: priority } },
    預定作業日期: { date: date ? { start: date } : null },
  } });
  const notion = { queryAll: async () => [
    todo('回桃園待辦', '急', '2026-08-01'),
    todo('一般待買', '中', '', '🛒 待買清單'),
    todo('明天要買', '中', '2026-07-30', '🛒 待買清單'),
  ] };
  const result = await getTodoReminders(notion, 'db', '2026-07-29');
  assert.deepEqual(result.map((item) => item.name), ['回桃園待辦', '明天要買']);
  const message = buildMorningMessage({ today: '2026-07-29', todos: result });
  assert.match(message, /【 待買 】/);
  assert.match(message, /明天要買（明天）/);
  assert.match(message, /【 待辦 】/);
  assert.match(message, /回桃園待辦（3 天後）/);
  assert.doesNotMatch(message, /✅|🛒|🔥|⭐/);
});

test('逾期未完成項目每天顯示逾期天數', async () => {
  const notion = { queryAll: async () => [{ properties: {
    項目名稱: { type: 'title', title: [{ plain_text: '整理行李' }] },
    屬性: { select: { name: '✅ 待辦事項' } },
    優先級: { select: { name: '中' } },
    預定作業日期: { date: { start: '2026-08-01' } },
  } }] };
  const todos = await getTodoReminders(notion, 'db', '2026-08-03');
  const message = buildMorningMessage({ today: '2026-08-03', todos });
  assert.match(message, /整理行李（逾期 2 天）/);
});

test('急件未設定日期時不顯示多餘文字', async () => {
  const notion = { queryAll: async () => [{ properties: {
    項目名稱: { type: 'title', title: [{ plain_text: '整理嬰兒用品' }] },
    屬性: { select: { name: '✅ 待辦事項' } },
    優先級: { select: { name: '急' } },
    預定作業日期: { date: null },
  } }] };
  const todos = await getTodoReminders(notion, 'db', '2026-07-19');
  const message = buildMorningMessage({ today: '2026-07-19', todos });
  assert.match(message, /【 待辦 】\n整理嬰兒用品/);
  assert.doesNotMatch(message, /未設定日期/);
});

test('早晨提醒使用 Flex 卡片並只提供一個開啟 App 處理按鈕', async () => {
  const notion = { queryAll: async () => [bill('網路費', '2026-07-16', 999, false, 'bill-page-id')] };
  const calendarClient = { listEvents: async () => [] };
  const message = await createMorningMessage({
    notion,
    config: { billDbId: 'db' },
    now: new Date('2026-07-14T01:00:00Z'),
    calendarClient,
    weatherData: null,
  });
  assert.equal(message.type, 'flex');
  assert.equal(message.altText, '☀️ 今日小叮嚀｜7/14（二）');
  assert.equal(message.contents.header.contents[0].text, '☀️ 今日小叮嚀');
  assert.deepEqual(message.contents.footer.contents[0].action, {
    type: 'uri',
    label: '開啟 App 處理',
    uri: 'https://my-secretary-fawn.vercel.app/',
  });
});

test('Flex 卡片將待辦逾期標成紅色小字且不加項目符號', () => {
  const text = buildMorningMessage({
    today: '2026-08-03',
    todos: [{ name: '整理行李', type: '✅ 待辦事項', priority: '中', dueDate: '2026-08-01' }],
  });
  const message = buildMorningFlexMessage(text, '☀️ 今日小叮嚀');
  const json = JSON.stringify(message);
  assert.match(json, /整理行李/);
  assert.match(json, /逾期 2 天/);
  assert.match(json, /#D85C5C/);
  assert.doesNotMatch(json, /・整理行李/);
});

test('正式每日小叮嚀會推播給所有設定的收件人', async () => {
  const recipients = [];
  const fetchImpl = async (_url, options) => {
    recipients.push(JSON.parse(options.body).to);
    return { ok: true };
  };
  const sent = await pushLine('測試提醒', {
    lineToken: 'token',
    lineUserIds: ['primary-user', 'secondary-user'],
  }, fetchImpl);
  assert.equal(sent, 2);
  assert.deepEqual(recipients, ['primary-user', 'secondary-user']);
});

test('21:00 預告以明天為基準合併行程、待繳與待辦', async () => {
  const todoPage = { properties: {
    項目名稱: { type: 'title', title: [{ plain_text: '回桃園待辦' }] },
    屬性: { select: { name: '✅ 待辦事項' } },
    優先級: { select: { name: '急' } },
    預定作業日期: { date: { start: '2026-07-19' } },
  } };
  const notion = { queryAll: async (dbId) => (dbId === 'todo-db'
    ? [todoPage]
    : [bill('信用卡費', '2026-07-20', 3500, false, 'bill-id')]) };
  const calendarClient = { listEvents: async (start, end) => {
    assert.equal(start, '2026-07-19');
    assert.equal(end, '2026-07-20');
    return [{ summary: '親子活動', start: { date: '2026-07-19' }, end: { date: '2026-07-20' } }];
  } };
  const message = await createMorningMessage({
    notion,
    config: { billDbId: 'bill-db', todoDbId: 'todo-db' },
    now: new Date('2026-07-18T13:00:00Z'),
    calendarClient,
    weatherData: { line: '台北 26–33°C｜降雨 100%', reminder: '☂️ 明天容易下雨，出門記得帶傘喔！' },
    dayOffset: 1,
  });
  const json = JSON.stringify(message);
  assert.equal(message.type, 'flex');
  assert.equal(message.altText, '🌙 明日小叮嚀｜7/19（日）');
  assert.match(json, /行程/);
  assert.match(json, /待繳提醒｜逾期／3 天內/);
  assert.match(json, /信用卡費（2 天後到期）/);
  assert.match(json, /待辦/);
  assert.match(json, /回桃園待辦/);
  assert.match(json, /明天/);
});

test('21:00 預告沒有行程時顯示明天沒有行程', () => {
  const message = buildMorningMessage({
    today: '2026-07-22', labelDate: '2026-07-21', heading: '明日小叮嚀',
    todos: [{ name: '準備用品', type: '✅ 待辦事項', priority: '急', dueDate: '2026-07-22' }],
  });
  assert.match(message, /明天沒有行程/);
  assert.doesNotMatch(message, /今天沒有行程/);
});
