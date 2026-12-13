/**
 * Cloudflare Workers - 动态生成/合并日历 ICS
 *
 * 用法：
 *   /api/calendar?sources=holidays,lunar,solar&holidayApi=xxx&year=2024-2027
 */

import dayjs from 'dayjs';
import { ICalCalendar } from 'ical-generator';
import axios from 'axios';

// ===== 内存缓存（实例生命周期内有效）=====
const memoryCache = new Map();

// ===== 辅助：去除字符串中的 emoji =====
function stripAllEmoji(str) {
  return str.replace(/[\u{1F300}-\u{1F5FF}]|[\u{1F600}-\u{1F64F}]|[\u{1F680}-\u{1F6FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F900}-\u{1F9FF}]|[\u{1F1E0}-\u{1F1FF}]/gu, '').replace(/\s+/g, ' ').trim();
}

// ===== 延迟加载业务模块 =====
let _lunarCalc, _festivals;

async function getLunarCalc() {
  if (!_lunarCalc) {
    const module = await import('./lunar-calc.js');
    _lunarCalc = module.default;
  }
  return _lunarCalc;
}

async function getFestivals() {
  if (!_festivals) {
    const module = await import('./festivals.js');
    _festivals = module.default;
  }
  return _festivals;
}

// ===== 节假日数据抓取（独立实现，支持自定义 API）=====

/**
 * 抓取单年节假日数据
 * @param {number} year
 * @param {string|null} apiBase - 自定义 API 模板，用 {year} 替换年份
 * @returns {Promise<Object>} - { holidays, workdays, holidayRanges }
 */
async function fetchYearHolidays(year, apiBase) {
  const cacheKey = `holiday-${year}-${apiBase || 'default'}`;
  if (memoryCache.has(cacheKey)) {
    return memoryCache.get(cacheKey);
  }

  const url = (apiBase || 'https://timor.tech/api/holiday/year/{year}').replace('{year}', year);
  console.log(`[fetch] 抓取 ${year} 节假日：${url}`);

  try {
    const resp = await axios.get(url, {
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; CalendarTool/1.0)',
        'Accept': 'application/json',
      },
    });

    const data = resp.data;
    let result;

    if (data.holiday) {
      // timor.tech 格式
      result = parseTimorFormat(data);
    } else if (data.holidays && Array.isArray(data.holidays)) {
      // 简化数组格式
      result = parseSimpleFormat(data);
    } else {
      throw new Error(`不支持的 API 返回格式（year=${year}）`);
    }

    memoryCache.set(cacheKey, result);
    return result;
  } catch (err) {
    console.error(`[fetch] ${year} 抓取失败：`, err.message);
    throw err;
  }
}

/**
 * 解析 timor.tech 格式
 * { holiday: { "01-01": { holiday:true, name:"元旦", wage:1, date:"2024-01-01" } } }
 */
function parseTimorFormat(data) {
  const holidayRanges = [];
  const workdays = [];
  const holidays = [];

  const entries = Object.entries(data.holiday || {});
  entries.sort((a, b) => a[1].date.localeCompare(b[1].date));

  let i = 0;

  while (i < entries.length) {
    const [mmdd, detail] = entries[i];

    if (detail.holiday === true) {
      const name = detail.name;
      let rangeEnd = detail.date;

      let j = i + 1;
      while (j < entries.length && entries[j][1].holiday === true) {
        const nextDate = dayjs(entries[j][1].date);
        const currentEndDate = dayjs(rangeEnd);
        // 日期必须连续（下一天 = 当前结束日期 +1 天）才合并
        if (nextDate.diff(currentEndDate.add(1, 'day'), 'day') === 0) {
          rangeEnd = entries[j][1].date;
          j++;
        } else {
          break;
        }
      }

      holidayRanges.push({ name, start: detail.date, end: rangeEnd, wage: detail.wage || 1 });

      let d = dayjs(detail.date);
      const end = dayjs(rangeEnd);
      while (d.isSame(end) || d.isBefore(end)) {
        holidays.push({ date: d.format('YYYY-MM-DD'), name, isOffDay: true });
        d = d.add(1, 'day');
      }

      i = j;
    } else if (detail.holiday === false && detail.name && detail.name.includes('补班')) {
      workdays.push({ date: detail.date, name: detail.name, isOffDay: false });
      i++;
    } else {
      i++;
    }
  }

  return { holidays, workdays, holidayRanges };
}

/**
 * 解析简化数组格式
 * { holidays: [{ date?, start?, end?, name }], workdays: [{ date, name }] }
 */
function parseSimpleFormat(data) {
  const holidayRanges = [];
  const workdays = [];
  const holidays = [];

  for (const h of data.holidays || []) {
    if (h.start && h.end) {
      holidayRanges.push({ name: h.name, start: h.start, end: h.end, wage: h.wage || 1 });
      let d = dayjs(h.start);
      const end = dayjs(h.end);
      while (d.isSame(end) || d.isBefore(end)) {
        holidays.push({ date: d.format('YYYY-MM-DD'), name: h.name, isOffDay: true });
        d = d.add(1, 'day');
      }
    } else {
      holidayRanges.push({ name: h.name, start: h.date, end: h.date, wage: h.wage || 1 });
      holidays.push({ date: h.date, name: h.name, isOffDay: true });
    }
  }

  for (const w of data.workdays || []) {
    workdays.push({ date: w.date, name: w.name || '调休上班', isOffDay: false });
  }

  return { holidays, workdays, holidayRanges };
}

/**
 * 将节假日数据转为日历事件列表
 */
function flattenHolidays(holidaysData, icons = true) {
  const prefix = icons ? '🎉 ' : '';
  const workPrefix = icons ? '💼 ' : '';
  const events = [];
  for (const [, data] of Object.entries(holidaysData)) {
    for (const range of data.holidayRanges || []) {
      events.push({
        date: range.start,
        endDate: range.end,
        summary: `${prefix}${range.name}（假期）`,
        description: `${range.name}假期 ${range.start} ~ ${range.end}`,
        type: 'holiday',
        busy: 'free',
      });
    }
    for (const wd of data.workdays || []) {
      events.push({
        date: wd.date,
        summary: `${workPrefix}${wd.name}`,
        description: '调休安排：需要上班',
        type: 'workday',
        busy: 'busy',
      });
    }
  }
  return events;
}

// ===== 事件去重 + 添加辅助 =====

/**
 * 生成事件的去重 key
 * 同一天 + 同标题视为重复（忽略 emoji 前缀差异）
 */
function dedupeKey(ev) {
  const date = ev.date || '';
  const summary = (ev.summary || '').replace(/^[\s\S]{0,4}?\s/, ''); // 去掉前 2 个字符（emoji+空格）
  const endDate = ev.endDate || '';
  return `${date}|${summary}|${endDate}`;
}

/**
 * 创建一个带去重功能的事件收集器
 * @returns {{ add: (cal, ev) => void, stats: () => { total: number, duplicates: number } }}
 */
function createEventCollector() {
  const seen = new Set();
  let total = 0;
  let duplicates = 0;

  function add(cal, ev) {
    const key = dedupeKey(ev);
    total++;
    if (seen.has(key)) {
      duplicates++;
      return;
    }
    seen.add(key);
    try {
      const opts = {
        summary: ev.summary || '',
        description: ev.description || '',
        allDay: true,
      };

      if (ev.endDate) {
        opts.start = dayjs(ev.date).toDate();
        opts.end = dayjs(ev.endDate).add(1, 'day').toDate();
      } else {
        opts.start = dayjs(ev.date).toDate();
      }

      if (ev.busy === 'busy') opts.busyStatus = 'BUSY';
      else if (ev.busy === 'free') opts.busyStatus = 'FREE';

      cal.createEvent(opts);
    } catch (e) {
      // 跳过无效事件
    }
  }

  return {
    add,
    stats() {
      return { total, duplicates, unique: total - duplicates };
    },
  };
}

// ===== 预览端点处理 =====

async function handlePreviewRequest(searchParams, corsHeaders) {
  const sources = searchParams.get('sources');
  const holidayApi = searchParams.get('holidayApi');
  const year = searchParams.get('year');
  const limitStr = searchParams.get('limit');

  const sourceList = sources
    ? sources.split(',').map(s => s.trim().toLowerCase())
    : ['holidays', 'lunar', 'solar', 'festivals'];

  const validSources = ['holidays', 'lunar', 'solar', 'yiji', 'festivals'];
  const filtered = sourceList.filter(s => validSources.includes(s));

  if (filtered.length === 0) {
    return new Response(JSON.stringify({ error: '至少需要一个有效的 sources 参数' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }

  const limit = limitStr ? parseInt(limitStr, 10) : 50;

  try {
    const current = dayjs().year();
    let startYear, endYear;

    if (year) {
      if (year.includes('-')) {
        [startYear, endYear] = year.split('-').map(Number);
      } else {
        startYear = endYear = Number(year);
      }
    } else {
      startYear = current;
      endYear = current + 2;
    }

    const allEvents = [];

    // 1. 节假日
    if (filtered.includes('holidays')) {
      try {
        const years = [];
        for (let y = startYear; y <= endYear; y++) years.push(y);

        const holidaysData = {};
        for (const y of years) {
          holidaysData[y] = await fetchYearHolidays(y, holidayApi || null);
        }

        const events = flattenHolidays(holidaysData, true);
        allEvents.push(...events);
      } catch (e) {
        console.error('[preview] 节假日抓取失败：', e.message);
      }
    }

    // 2. 农历 + 节气 + 宜忌
    const { calcLunarEventsByYears } = await getLunarCalc();
    const lunarData = calcLunarEventsByYears(startYear, endYear);

    if (filtered.includes('lunar') && lunarData.lunarEvents) {
      allEvents.push(...lunarData.lunarEvents.map(ev => ({
        date: ev.date,
        summary: ev.summary,
        type: 'lunar',
      })));
    }
    if (filtered.includes('solar') && lunarData.solarTermEvents) {
      allEvents.push(...lunarData.solarTermEvents.map(ev => ({
        date: ev.date,
        summary: ev.summary,
        type: 'solar-term',
      })));
    }
    if (filtered.includes('yiji') && lunarData.yiJiEvents) {
      allEvents.push(...lunarData.yiJiEvents.map(ev => ({
        date: ev.date,
        summary: ev.summary,
        type: 'yiji',
      })));
    }

    // 3. 普通节日
    if (filtered.includes('festivals')) {
      try {
        const { getFestivalEvents } = await getFestivals();
        const events = getFestivalEvents(startYear, endYear);
        allEvents.push(...events.map(ev => ({
          date: ev.date,
          summary: ev.summary,
          type: 'festival',
        })));
      } catch (e) {
        console.error('[preview] 节日生成失败：', e.message);
      }
    }

    // 按日期排序
    allEvents.sort((a, b) => a.date.localeCompare(b.date));

    // 过滤：只显示从今天开始的事件
    const today = dayjs().format('YYYY-MM-DD');
    const upcomingEvents = allEvents.filter(ev => ev.date >= today);

    // 限制数量
    const limitedEvents = upcomingEvents.slice(0, limit);

    const preview = {
      total: upcomingEvents.length,
      showing: limitedEvents.length,
      dateRange: {
        start: startYear,
        end: endYear,
      },
      events: limitedEvents,
    };

    return new Response(JSON.stringify(preview), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 's-maxage=1800, stale-while-revalidate=3600',
        ...corsHeaders,
      },
    });

  } catch (error) {
    console.error('[preview] 错误：', error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', ...corsHeaders },
    });
  }
}

// ===== 主生成逻辑 =====

async function generateCalendar({ sources, holidayApi, year, icons = true }) {
  const current = dayjs().year();
  let startYear, endYear;

  if (year) {
    if (year.includes('-')) {
      [startYear, endYear] = year.split('-').map(Number);
    } else {
      startYear = endYear = Number(year);
    }
  } else {
    startYear = current - 5;
    endYear = current + 2;
  }

  const versionSuffix = icons ? '（带图标版）' : '（无图标版）';
  const cal = new ICalCalendar({ name: `定制日历 ${startYear}-${endYear}${versionSuffix}` });
  const collector = createEventCollector();

  // 1. 节假日
  if (sources.includes('holidays')) {
    console.log('[generate] 抓取节假日数据...');
    try {
      const years = [];
      for (let y = startYear; y <= endYear; y++) years.push(y);

      const holidaysData = {};
      for (const y of years) {
        holidaysData[y] = await fetchYearHolidays(y, holidayApi || null);
      }

      const events = flattenHolidays(holidaysData, icons);
      events.forEach(ev => collector.add(cal, ev));
      console.log(`[generate] 节假日事件：${events.length} 条`);
    } catch (e) {
      console.error('[generate] 节假日抓取失败：', e.message);
    }
  }

  // 2. 农历 + 节气 + 宜忌
  const { calcLunarEventsByYears } = await getLunarCalc();
  const lunarData = calcLunarEventsByYears(startYear, endYear);

  function processEvents(evList) {
    if (!icons) evList.forEach(ev => { ev.summary = stripAllEmoji(ev.summary); });
    evList.forEach(ev => collector.add(cal, ev));
  }

  if (sources.includes('lunar') && lunarData.lunarEvents) {
    console.log(`[generate] 农历事件：${lunarData.lunarEvents.length} 条`);
    processEvents(lunarData.lunarEvents);
  }
  if (sources.includes('solar') && lunarData.solarTermEvents) {
    console.log(`[generate] 节气事件：${lunarData.solarTermEvents.length} 条`);
    processEvents(lunarData.solarTermEvents);
  }
  if (sources.includes('yiji') && lunarData.yiJiEvents) {
    console.log(`[generate] 宜忌事件：${lunarData.yiJiEvents.length} 条`);
    processEvents(lunarData.yiJiEvents);
  }

  // 3. 普通节日
  if (sources.includes('festivals')) {
    console.log('[generate] 生成普通节日...');
    try {
      const { getFestivalEvents } = await getFestivals();
      const events = getFestivalEvents(startYear, endYear);
      if (!icons) events.forEach(ev => { ev.summary = stripAllEmoji(ev.summary); });
      events.forEach(ev => collector.add(cal, ev));
      console.log(`[generate] 节日事件：${events.length} 条`);
    } catch (e) {
      console.error('[generate] 节日生成失败：', e.message);
    }
  }

  const { unique, duplicates: dupCount } = collector.stats();
  if (dupCount > 0) {
    console.log(`[generate] 去重完成：共 ${unique} 条唯一事件，移除 ${dupCount} 条重复`);
  }

  return cal.toString();
}

// ===== GitHub Pages 静态文件代理（标准请求走静态文件，更可靠）=====

const GITHUB_PAGES_BASE = 'https://jwokr.github.io/calendar-subscription-tool/';

// 标准 sources 组合 → 静态文件名映射
const STATIC_FILE_MAP = {
  'holidays': 'china-holidays',
  'lunar': 'lunar-calendar',
  'solar': 'solar-terms',
  'yiji': 'yi-ji',
  'festivals': 'festivals',
  'holidays,lunar,solar,festivals': 'all-in-one',
};

/**
 * 尝试从 GitHub Pages 获取静态 ICS 文件
 * 仅适用于标准请求（无自定义 year/holidayApi）
 * @returns {Promise<string|null>}
 */
async function fetchStaticICS(sourcesKey, icons) {
  const baseName = STATIC_FILE_MAP[sourcesKey];
  if (!baseName) return null;

  const suffix = icons ? '' : '-noicon';
  const url = `${GITHUB_PAGES_BASE}${baseName}${suffix}.ics`;

  console.log(`[静态代理] 请求：${url}`);
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'CalendarTool/1.0' },
    });
    if (!resp.ok) {
      console.log(`[静态代理] 失败：HTTP ${resp.status}`);
      return null;
    }
    const text = await resp.text();
    // 简单校验：确保是有效的 ICS
    if (!text.includes('BEGIN:VCALENDAR')) {
      console.log('[静态代理] 返回内容非 ICS');
      return null;
    }
    console.log(`[静态代理] 成功，${text.length} 字节`);
    return text;
  } catch (e) {
    console.log(`[静态代理] 异常：${e.message}`);
    return null;
  }
}

// ===== Cloudflare Workers Handler =====

/**
 * 生成美化版 HTML 页面
 */
function renderHTML(origin) {
  const repoUrl = `${origin}/api/calendar`;
  const webcalUrl = origin.replace('https://', 'webcal://') + '/api/calendar';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>📅 日历订阅源 (Cloudflare Workers)</title>
    <style>
        * { margin:0; padding:0; box-sizing:border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); min-height:100vh; padding:20px; }
        .container { max-width:800px; margin:0 auto; }
        .header-card { background:white; border-radius:20px; padding:40px; margin-bottom:20px; box-shadow:0 20px 60px rgba(0,0,0,0.3); text-align:center; }
        h1 { color:#667eea; margin-bottom:10px; font-size:28px; }
        .update-time { color:#999; font-size:14px; }
        .section-title { color:white; font-size:20px; font-weight:700; margin:30px 0 15px 5px; text-shadow:0 2px 4px rgba(0,0,0,0.2); }
        .card { background:white; border-radius:16px; padding:24px; margin-bottom:15px; border-left:5px solid #667eea; box-shadow:0 4px 12px rgba(0,0,0,0.1); transition:transform 0.2s, box-shadow 0.2s; }
        .card:hover { transform:translateX(6px); box-shadow:0 8px 20px rgba(0,0,0,0.15); }
        .card h3 { color:#333; margin-bottom:8px; font-size:17px; }
        .card p { color:#666; font-size:14px; margin-bottom:14px; line-height:1.5; }
        .card.allinone { border-left-color:#48bb78; background:linear-gradient(135deg, #f0fff4 0%, #c6f6d5 100%); }
        .subscription-url { background:#f8f9fa; border:2px solid #e9ecef; border-radius:10px; padding:12px 16px; font-family:'Courier New',monospace; font-size:13px; color:#667eea; word-break:break-all; cursor:pointer; transition:all 0.2s; user-select:all; }
        .subscription-url:hover { background:#e7f0ff; border-color:#667eea; }
        .url-label { display:block; color:#999; font-size:12px; margin-bottom:4px; font-weight:500; }
        .badge { display:inline-block; background:#667eea; color:white; padding:3px 10px; border-radius:12px; font-size:11px; margin-left:8px; font-weight:600; vertical-align:middle; }
        .version-label { font-size:13px; color:#999; font-weight:400; margin-left:6px; }
        .btn { display:inline-block; padding:14px 32px; border-radius:12px; text-decoration:none; font-weight:600; font-size:15px; transition:all 0.2s; cursor:pointer; border:none; }
        .btn-primary { background:linear-gradient(135deg, #667eea 0%, #764ba2 100%); color:white; box-shadow:0 4px 12px rgba(102,126,234,0.4); }
        .btn-primary:hover { transform:translateY(-2px); box-shadow:0 6px 20px rgba(102,126,234,0.5); }
        .guide-card { background:white; border-radius:16px; padding:30px; margin-bottom:20px; box-shadow:0 4px 12px rgba(0,0,0,0.1); }
        .guide-card h2 { color:#667eea; margin-bottom:20px; font-size:22px; }
        .step { display:flex; margin-bottom:20px; align-items:flex-start; }
        .step-num { background:linear-gradient(135deg, #667eea 0%, #764ba2 100%); color:white; width:36px; height:36px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:16px; flex-shrink:0; margin-right:16px; margin-top:2px; }
        .step-content { flex:1; }
        .step-content h4 { color:#333; margin-bottom:6px; font-size:15px; }
        .step-content p { color:#666; font-size:14px; line-height:1.6; }
        .tab-bar { display:flex; border-bottom:2px solid rgba(255,255,255,0.3); margin-bottom:20px; }
        .tab { padding:12px 24px; cursor:pointer; color:rgba(255,255,255,0.7); font-weight:500; border-bottom:2px solid transparent; margin-bottom:-2px; transition:all 0.2s; }
        .tab.active { color:white; border-bottom-color:white; font-weight:600; }
        .tab-content { display:none; }
        .tab-content.active { display:block; }
        .copy-toast { position:fixed; bottom:30px; left:50%; transform:translateX(-50%) translateY(100px); background:#333; color:white; padding:12px 24px; border-radius:10px; font-size:14px; transition:transform 0.3s; z-index:999; }
        .copy-toast.show { transform:translateX(-50%) translateY(0); }
        .footer { text-align:center; color:rgba(255,255,255,0.8); font-size:13px; margin-top:30px; padding-bottom:20px; }
        .footer a { color:white; text-decoration:underline; }
        .icon-toggle { display:flex; align-items:center; justify-content:center; gap:16px; background:white; border-radius:16px; padding:16px 24px; margin-bottom:20px; box-shadow:0 4px 12px rgba(0,0,0,0.08); }
        .toggle-label { font-size:15px; color:#333; font-weight:500; }
        .toggle-switch { position:relative; width:56px; height:30px; cursor:pointer; display:inline-block; flex-shrink:0; }
        .toggle-switch input { opacity:0; width:0; height:0; position:absolute; }
        .toggle-track { position:absolute; inset:0; border-radius:30px; transition:background 0.3s; }
        .toggle-dot { position:absolute; top:3px; width:24px; height:24px; border-radius:50%; background:white; box-shadow:0 2px 4px rgba(0,0,0,0.2); transition:left 0.3s; }
        .toggle-switch input:not(:checked) ~ .toggle-track { background:#667eea; }
        .toggle-switch input:checked ~ .toggle-track { background:#f093fb; }
        .toggle-switch input:not(:checked) ~ .toggle-dot { left:3px; }
        .toggle-switch input:checked ~ .toggle-dot { left:29px; }
        .toggle-text { font-size:13px; color:#666; min-width:70px; text-align:center; }
        .merge-tags { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px; }

        /* 协议切换开关 */
        .protocol-toggle { display:flex; align-items:center; justify-content:center; gap:16px; background:white; border-radius:16px; padding:16px 24px; margin-bottom:20px; box-shadow:0 4px 12px rgba(0,0,0,0.08); flex-wrap:wrap; }
        .merge-tag { background:rgba(72,187,120,0.15); color:#2f855a; padding:3px 10px; border-radius:8px; font-size:12px; font-weight:600; }

        /* 事件预览标签页样式 */
        .preview-section { background:white; border-radius:16px; padding:24px; margin-top:20px; box-shadow:0 4px 12px rgba(0,0,0,0.1); display:none; }
        .preview-section.active { display:block; }
        .preview-header { display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:10px; }
        .preview-header h3 { color:#333; font-size:18px; }
        .preview-stats { color:#666; font-size:13px; background:#f8f9fa; padding:6px 12px; border-radius:8px; }
        .preview-list { max-height:500px; overflow-y:auto; }
        .preview-item { display:flex; padding:12px 0; border-bottom:1px solid #f0f0f0; align-items:center; }
        .preview-item:last-child { border-bottom:none; }
        .preview-date { background:#667eea; color:white; padding:6px 12px; border-radius:8px; font-size:12px; font-weight:600; min-width:100px; text-align:center; margin-right:16px; flex-shrink:0; }
        .preview-date.holiday { background:#48bb78; }
        .preview-date.workday { background:#ed8936; }
        .preview-date.festival { background:#e53e3e; }
        .preview-date.lunar { background:#805ad5; }
        .preview-date.solar-term { background:#dd6b20; }
        .preview-date.yiji { background:#718096; }
        .preview-info { flex:1; }
        .preview-summary { color:#333; font-size:14px; font-weight:500; }
        .preview-meta { display:flex; align-items:center; gap:8px; margin-top:4px; }
        .preview-countdown { color:#667eea; font-size:12px; font-weight:600; }
        .preview-error { text-align:center; padding:40px; color:#e74c3c; }
        .preview-type { color:#999; font-size:11px; margin-left:8px; background:#f0f0f0; padding:2px 8px; border-radius:4px; }
        .preview-loading { text-align:center; padding:40px; color:#666; }
        .preview-empty { text-align:center; padding:40px; color:#999; }
        .btn-preview { background:linear-gradient(135deg, #48bb78 0%, #38a169 100%); color:white; padding:10px 20px; border-radius:10px; border:none; font-weight:600; cursor:pointer; transition:all 0.2s; width:100%; }
        .btn-preview:hover { transform:translateY(-2px); box-shadow:0 4px 12px rgba(72,187,120,0.4); }
        .btn-preview:disabled { opacity:0.6; cursor:not-allowed; transform:none; }
    </style>
</head>
<body>
    <div class="container">
        <!-- 头部 -->
        <div class="header-card">
            <h1>📅 日历订阅源</h1>
            <div class="update-time">⚡ 由 Cloudflare Workers 动态生成</div>
        </div>

        <!-- 图标版本切换 -->
        <div class="icon-toggle">
            <span class="toggle-text" id="toggleText">📝 无图标版</span>
            <label class="toggle-switch">
                <input type="checkbox" id="iconToggle" onchange="toggleIconMode()">
                <span class="toggle-track"></span>
                <span class="toggle-dot"></span>
            </label>
            <span class="toggle-label">订阅版本</span>
        </div>

        <!-- 协议切换 -->
        <div class="protocol-toggle">
            <span class="toggle-text" id="protocolText">🔒 HTTPS 协议</span>
            <label class="toggle-switch">
                <input type="checkbox" id="protocolToggle" onchange="toggleProtocolMode()">
                <span class="toggle-track"></span>
                <span class="toggle-dot"></span>
            </label>
            <span class="toggle-label">订阅协议</span>
        </div>

        <!-- 标签栏 -->
        <div class="tab-bar">
            <div class="tab active" onclick="switchTab('subscribe')">📡 订阅日历</div>
            <div class="tab" onclick="switchTab('preview')">👁️ 预览事件</div>
            <div class="tab" onclick="switchTab('customize')">⚙️ 定制我的日历</div>
            <div class="tab" onclick="switchTab('guide')">📱 使用教程</div>
        </div>

        <!-- 订阅标签页 -->
        <div id="tab-subscribe" class="tab-content active">
            <!-- 🃏 推荐 -->
            <div class="section-title">🃏 推荐</div>
            <div class="card allinone">
                <h3>🚀 全能日历 <span class="version-label">（无图标版）</span> <span class="badge" style="background:#48bb78;">ALL-IN-ONE</span></h3>
                <p>合并所有日历源，一个订阅搞定所有</p>
                <div class="merge-tags">
                    <span class="merge-tag">🇨🇳 中国节假日</span>
                    <span class="merge-tag">🌙 农历日历</span>
                    <span class="merge-tag">☀️ 二十四节气</span>
                    <span class="merge-tag">🎉 普通节日</span>
                </div>
                <div class="url-label" id="label-all-in-one">📝 无图标版（HTTPS）</div>
                <div class="subscription-url" onclick="copyUrl(this)" data-icon="${repoUrl}?sources=holidays,lunar,solar,festivals" data-noicon="${repoUrl}?sources=holidays,lunar,solar,festivals&icons=false" data-webcal-icon="${webcalUrl}?sources=holidays,lunar,solar,festivals" data-webcal-noicon="${webcalUrl}?sources=holidays,lunar,solar,festivals&icons=false">${repoUrl}?sources=holidays,lunar,solar,festivals&icons=false</div>
            </div>

            <!-- 📋 宜忌日历 -->
            <div class="section-title">📋 宜忌日历</div>
            <div class="card">
                <h3>📋 宜忌日历 <span class="version-label">（无图标版）</span></h3>
                <p>每日宜忌 + 吉神凶煞（传统黄历）</p>
                <div class="url-label" id="label-yiji">📝 无图标版（HTTPS）</div>
                <div class="subscription-url" onclick="copyUrl(this)" data-icon="${repoUrl}?sources=yiji" data-noicon="${repoUrl}?sources=yiji&icons=false" data-webcal-icon="${webcalUrl}?sources=yiji" data-webcal-noicon="${webcalUrl}?sources=yiji&icons=false">${repoUrl}?sources=yiji&icons=false</div>
            </div>

            <!-- 🇨🇳 中国节假日 · 农历 · 节气 · 节日 -->
            <div class="section-title">🇨🇳 中国节假日 · 农历 · 节气 · 节日</div>
            <div class="card">
                <h3>🇨🇳 中国节假日 <span class="version-label">（无图标版）</span></h3>
                <p>国务院办公厅发布的法定节假日 + 调休安排</p>
                <div class="url-label" id="label-holidays">📝 无图标版（HTTPS）</div>
                <div class="subscription-url" onclick="copyUrl(this)" data-icon="${repoUrl}?sources=holidays" data-noicon="${repoUrl}?sources=holidays&icons=false" data-webcal-icon="${webcalUrl}?sources=holidays" data-webcal-noicon="${webcalUrl}?sources=holidays&icons=false">${repoUrl}?sources=holidays&icons=false</div>
            </div>
            <div class="card">
                <h3>🌙 农历日历 <span class="version-label">（无图标版）</span></h3>
                <p>农历日期 + 传统节日（春节、中秋、端午等）</p>
                <div class="url-label" id="label-lunar">📝 无图标版（HTTPS）</div>
                <div class="subscription-url" onclick="copyUrl(this)" data-icon="${repoUrl}?sources=lunar" data-noicon="${repoUrl}?sources=lunar&icons=false" data-webcal-icon="${webcalUrl}?sources=lunar" data-webcal-noicon="${webcalUrl}?sources=lunar&icons=false">${repoUrl}?sources=lunar&icons=false</div>
            </div>
            <div class="card">
                <h3>☀️ 二十四节气 <span class="version-label">（无图标版）</span></h3>
                <p>完整二十四节气，精准到分钟</p>
                <div class="url-label" id="label-solar">📝 无图标版（HTTPS）</div>
                <div class="subscription-url" onclick="copyUrl(this)" data-icon="${repoUrl}?sources=solar" data-noicon="${repoUrl}?sources=solar&icons=false" data-webcal-icon="${webcalUrl}?sources=solar" data-webcal-noicon="${webcalUrl}?sources=solar&icons=false">${repoUrl}?sources=solar&icons=false</div>
            </div>
            <div class="card">
                <h3>🎉 普通节日 <span class="version-label">（无图标版）</span></h3>
                <p>公历节日 + 国际节日 + 动态日期节日</p>
                <div class="url-label" id="label-festivals">📝 无图标版（HTTPS）</div>
                <div class="subscription-url" onclick="copyUrl(this)" data-icon="${repoUrl}?sources=festivals" data-noicon="${repoUrl}?sources=festivals&icons=false" data-webcal-icon="${webcalUrl}?sources=festivals" data-webcal-noicon="${webcalUrl}?sources=festivals&icons=false">${repoUrl}?sources=festivals&icons=false</div>
            </div>
        </div>

        <!-- 定制标签页 -->
        <div id="tab-customize" class="tab-content">
            <div class="guide-card">
                <h2>⚙️ 定制我的日历</h2>
                <p style="color:#666; margin-bottom:24px; line-height:1.6;">填写以下配置，生成属于你的个性化日历订阅链接：</p>
                <div style="background:#f8f9fa; padding:20px; border-radius:12px; margin-bottom:20px;">
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:6px;">📡 自定义节假日 API（可选）</label>
                        <input type="text" id="holidayApi" placeholder="例如：https://timor.tech/api/holiday/year/{year}" value="https://timor.tech/api/holiday/year/{year}" style="width:100%; padding:10px; border:2px solid #e9ecef; border-radius:8px; font-size:14px;">
                        <small style="color:#999; margin-top:4px; display:block;">留空使用默认 API。{year} 会被替换为年份。</small>
                    </div>
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:8px;">📋 选择要包含的订阅源</label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;"><input type="checkbox" id="src-holidays" checked style="margin-right:8px;"> 🇨🇳 中国节假日（法定假日 + 调休）</label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;"><input type="checkbox" id="src-lunar" checked style="margin-right:8px;"> 🌙 农历日历</label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;"><input type="checkbox" id="src-solar" checked style="margin-right:8px;"> ☀️ 二十四节气</label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;"><input type="checkbox" id="src-yiji" style="margin-right:8px;"> 📋 宜忌日历</label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;"><input type="checkbox" id="src-festivals" checked style="margin-right:8px;"> 🎉 普通节日</label>
                    </div>
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:6px;">📅 年份范围</label>
                        <input type="text" id="yearRange" value="${dayjs().year()}-${dayjs().year() + 2}" placeholder="例如：${dayjs().year()}-${dayjs().year() + 2}" style="width:200px; padding:10px; border:2px solid #e9ecef; border-radius:8px; font-size:14px;">
                    </div>
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:8px;">🎨 显示图标</label>
                        <label style="display:inline-flex; align-items:center; cursor:pointer; margin-right:20px;"><input type="radio" name="icons" value="true" checked style="margin-right:6px;"> 显示 emoji 图标</label>
                        <label style="display:inline-flex; align-items:center; cursor:pointer;"><input type="radio" name="icons" value="false" style="margin-right:6px;"> 不显示图标</label>
                    </div>
                    <button onclick="generateCustomSubscription()" class="btn btn-primary" style="width:100%;">🚀 生成我的订阅链接</button>
                </div>
                <div id="custom-result" style="display:none; background:linear-gradient(135deg, #f0fff4 0%, #c6f6d5 100%); padding:20px; border-radius:12px; border-left:5px solid #48bb78;">
                    <h4 style="color:#2f855a; margin-bottom:10px;">✅ 你的个性化订阅链接已生成！</h4>
                    <div class="subscription-url" id="custom-url" onclick="copyUrl(this)"></div>
                    <p style="color:#666; font-size:13px; margin-top:8px;">💡 将此链接添加到你的日历应用（iOS 日历、Google Calendar、Outlook 等）</p>
                </div>
            </div>
        </div>

        <!-- 教程标签页 -->
        <div id="tab-guide" class="tab-content">
            <div class="guide-card">
                <h2>📱 如何订阅日历？</h2>
                <div class="step">
                    <div class="step-num">1</div>
                    <div class="step-content">
                        <h4>🍎 iOS / iPadOS</h4>
                        <p>打开 "日历" 应用 → 点击 "日历" → "添加日历" → "订阅日历" → 粘贴链接</p>
                    </div>
                </div>
                <div class="step">
                    <div class="step-num">2</div>
                    <div class="step-content">
                        <h4>🖥️ Android (Google Calendar)</h4>
                        <p>打开 calendar.google.com → 设置 → 添加日历 → 通过 URL → 粘贴链接</p>
                    </div>
                </div>
                <div class="step">
                    <div class="step-num">3</div>
                    <div class="step-content">
                        <h4>📧 Outlook</h4>
                        <p>打开 Outlook → "添加日历" → "从互联网" → 粘贴 ICS 链接</p>
                    </div>
                </div>
            </div>
        </div>

        <!-- 预览标签页 -->
        <div id="tab-preview" class="tab-content">
            <div class="guide-card">
                <h2>👁️ 日历事件预览</h2>
                <p style="color:#666; margin-bottom:20px; line-height:1.6;">选择要预览的日历源，查看即将发生的事件：</p>

                <div style="background:#f8f9fa; padding:20px; border-radius:12px; margin-bottom:20px;">
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:8px;">📋 选择订阅源</label>
                        <div style="display:flex; flex-wrap:wrap; gap:12px;">
                            <label style="display:flex; align-items:center; cursor:pointer;">
                                <input type="checkbox" id="preview-holidays" checked style="margin-right:6px;"> 🇨🇳 节假日
                            </label>
                            <label style="display:flex; align-items:center; cursor:pointer;">
                                <input type="checkbox" id="preview-lunar" checked style="margin-right:6px;"> 🌙 农历
                            </label>
                            <label style="display:flex; align-items:center; cursor:pointer;">
                                <input type="checkbox" id="preview-solar" checked style="margin-right:6px;"> ☀️ 节气
                            </label>
                            <label style="display:flex; align-items:center; cursor:pointer;">
                                <input type="checkbox" id="preview-yiji" style="margin-right:6px;"> 📋 宜忌
                            </label>
                            <label style="display:flex; align-items:center; cursor:pointer;">
                                <input type="checkbox" id="preview-festivals" checked style="margin-right:6px;"> 🎉 节日
                            </label>
                        </div>
                    </div>
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:6px;">📊 显示数量</label>
                        <select id="preview-limit" style="padding:10px; border:2px solid #e9ecef; border-radius:8px; font-size:14px;">
                            <option value="20">20 条</option>
                            <option value="50" selected>50 条</option>
                            <option value="100">100 条</option>
                            <option value="200">200 条</option>
                        </select>
                    </div>
                    <button onclick="loadPreview()" class="btn-preview" style="width:100%;">🔍 获取预览</button>
                </div>

                <!-- 预览结果 -->
                <div id="preview-result" class="preview-section">
                    <div class="preview-header">
                        <h3>📅 即将发生的事件</h3>
                        <span class="preview-stats" id="preview-stats"></span>
                    </div>
                    <div class="preview-list" id="preview-list"></div>
                </div>
            </div>
        </div>

        <div class="footer">
            <p>⚡ 由 Cloudflare Workers 动态生成 | 支持自定义参数</p>
            <p style="margin-top:8px;">💡 点击订阅链接可复制 | <a href="https://github.com/lixxxxxxxxxxxxxxxx/calendar-subscription-tool" target="_blank">GitHub 仓库</a></p>
        </div>
    </div>

    <div class="copy-toast" id="copyToast">✅ 已复制到剪贴板！</div>

    <script>
        // 图标模式切换（默认无图标）
        let iconMode = 'noicon';
        // 协议模式切换（默认 https）
        let protocolMode = 'https';

        function toggleIconMode() {
            const checked = document.getElementById('iconToggle').checked;
            iconMode = checked ? 'icon' : 'noicon';
            const label = iconMode === 'icon' ? '🎨 带图标版' : '📝 无图标版';
            document.getElementById('toggleText').textContent = label;

            updateSubscriptionUrls();
        }

        function toggleProtocolMode() {
            const checked = document.getElementById('protocolToggle').checked;
            protocolMode = checked ? 'webcal' : 'https';
            const label = protocolMode === 'webcal' ? '🌐 WebCal 协议' : '🔒 HTTPS 协议';
            document.getElementById('protocolText').textContent = label;

            updateSubscriptionUrls();
        }

        function updateSubscriptionUrls() {
            // 确定要使用的数据属性（dataset 属性名是 camelCase）
            const iconKey = protocolMode === 'webcal'
                ? 'webcal' + iconMode.charAt(0).toUpperCase() + iconMode.slice(1)
                : iconMode;

            // 更新所有卡片的显示
            document.querySelectorAll('.subscription-url').forEach(el => {
                const url = el.dataset[iconKey];
                if (url) {
                    el.textContent = url;
                }
            });

            // 更新自定义订阅链接
            const customUrlEl = document.getElementById('custom-url');
            if (customUrlEl && customUrlEl.dataset.https) {
                const url = protocolMode === 'webcal' ? customUrlEl.dataset.webcal : customUrlEl.dataset.https;
                customUrlEl.textContent = url;
            }

            // 更新所有标签的文本
            const versionLabel = iconMode === 'icon' ? '（带图标版）' : '（无图标版）';
            const protocolLabel = protocolMode === 'webcal' ? '（WebCal）' : '（HTTPS）';
            document.querySelectorAll('[id^="label-"]').forEach(el => {
                el.textContent = versionLabel + ' ' + protocolLabel;
            });

            // 更新所有卡片标题的版本标签
            document.querySelectorAll('.version-label').forEach(el => {
                el.textContent = versionLabel + ' ' + protocolLabel;
            });
        }

        function switchTab(tabName) {
            const tabs = ['subscribe', 'preview', 'customize', 'guide'];
            if (!tabs.includes(tabName)) return;
            document.querySelectorAll('.tab').forEach((tab, index) => {
                tab.classList.toggle('active', tabs[index] === tabName);
            });
            document.querySelectorAll('.tab-content').forEach(content => {
                content.classList.toggle('active', content.id === 'tab-' + tabName);
            });
        }

        function copyUrl(element) {
            const text = element.textContent;
            navigator.clipboard.writeText(text).then(() => {
                const toast = document.getElementById('copyToast');
                toast.classList.add('show');
                setTimeout(() => toast.classList.remove('show'), 2000);
            });
        }

        function generateCustomSubscription() {
            const holidayApi = document.getElementById('holidayApi').value.trim();
            const yearRange = document.getElementById('yearRange').value.trim();
            const sources = [];
            if (document.getElementById('src-holidays').checked) sources.push('holidays');
            if (document.getElementById('src-lunar').checked) sources.push('lunar');
            if (document.getElementById('src-solar').checked) sources.push('solar');
            if (document.getElementById('src-yiji').checked) sources.push('yiji');
            if (document.getElementById('src-festivals').checked) sources.push('festivals');
            if (sources.length === 0) { alert('请至少选择一个订阅源！'); return; }
            let apiUrl = '/api/calendar?sources=' + sources.join(',');
            if (holidayApi) apiUrl += '&holidayApi=' + encodeURIComponent(holidayApi);
            if (yearRange) apiUrl += '&year=' + encodeURIComponent(yearRange);
            if (document.querySelector('input[name="icons"]:checked').value === 'false') apiUrl += '&icons=false';

            // 生成 https 和 webcal 两种格式的链接
            const httpsUrl = window.location.origin + apiUrl;
            const webcalUrl = httpsUrl.replace('https://', 'webcal://');

            const resultDiv = document.getElementById('custom-result');
            const urlDiv = document.getElementById('custom-url');
            urlDiv.dataset.https = httpsUrl;
            urlDiv.dataset.webcal = webcalUrl;

            // 根据当前协议模式显示链接
            const displayUrl = protocolMode === 'webcal' ? webcalUrl : httpsUrl;
            urlDiv.textContent = displayUrl;

            resultDiv.style.display = 'block';
            resultDiv.scrollIntoView({ behavior: 'smooth' });
        }

        function loadPreview() {
            var sources = [];
            if (document.getElementById('preview-holidays').checked) sources.push('holidays');
            if (document.getElementById('preview-lunar').checked) sources.push('lunar');
            if (document.getElementById('preview-solar').checked) sources.push('solar');
            if (document.getElementById('preview-yiji').checked) sources.push('yiji');
            if (document.getElementById('preview-festivals').checked) sources.push('festivals');

            if (sources.length === 0) {
                alert('请至少选择一个订阅源！');
                return;
            }

            document.getElementById('preview-result').classList.add('active');
            var limit = document.getElementById('preview-limit').value;
            var previewBtn = document.querySelector('.btn-preview');
            var listDiv = document.getElementById('preview-list');
            var statsDiv = document.getElementById('preview-stats');

            previewBtn.disabled = true;
            previewBtn.textContent = '⏳ 加载中...';
            listDiv.innerHTML = '<div class="preview-loading">正在获取数据...</div>';

            var apiUrl = '/api/preview?sources=' + sources.join(',') + '&limit=' + limit;

            fetch(apiUrl)
                .then(function(res) { return res.json(); })
                .then(function(data) {
                    previewBtn.disabled = false;
                    previewBtn.textContent = '🔍 获取预览';

                    if (data.error) {
                        listDiv.innerHTML = '<div class="preview-error">❌ ' + data.error + '</div>';
                        statsDiv.textContent = '';
                        return;
                    }

                    if (!data.events || data.events.length === 0) {
                        listDiv.innerHTML = '<div class="preview-empty">暂无即将到来的事件</div>';
                        statsDiv.textContent = '';
                        return;
                    }

                    var typeLabels = {
                        'holiday': '🎉 节假日',
                        'lunar': '🌙 农历',
                        'solar': '☀️ 节气',
                        'yiji': '📋 宜忌',
                        'festival': '🎊 节日'
                    };

                    var typeColors = {
                        'holiday': 'holiday',
                        'lunar': 'lunar',
                        'solar': 'solar-term',
                        'yiji': 'yiji',
                        'festival': 'festival'
                    };

                    var today = new Date();
                    today.setHours(0, 0, 0, 0);

                    var html = '';
                    data.events.forEach(function(ev) {
                        var evDate = new Date(ev.date + 'T00:00:00');
                        var diffDays = Math.ceil((evDate - today) / (1000 * 60 * 60 * 24));
                        var countdownText = diffDays === 0 ? '今天' : (diffDays > 0 ? diffDays + ' 天后' : Math.abs(diffDays) + ' 天前');

                        var typeClass = typeColors[ev.type] || '';
                        var typeLabel = typeLabels[ev.type] || ev.type;

                        html += '<div class="preview-item">' +
                            '<div class="preview-date ' + typeClass + '">' + ev.date + '</div>' +
                            '<div class="preview-info">' +
                                '<div class="preview-summary">' + ev.summary + '</div>' +
                                '<div class="preview-meta">' +
                                    '<span class="preview-countdown">⏰ ' + countdownText + '</span>' +
                                    '<span class="preview-type">' + typeLabel + '</span>' +
                                '</div>' +
                            '</div>' +
                        '</div>';
                    });

                    listDiv.innerHTML = html;
                    statsDiv.textContent = '显示 ' + data.showing + ' / ' + data.total + ' 条事件（' + data.dateRange.start + '-' + data.dateRange.end + '）';
                })
                .catch(function(err) {
                    previewBtn.disabled = false;
                    previewBtn.textContent = '🔍 获取预览';
                    listDiv.innerHTML = '<div class="preview-error">❌ 网络错误：' + err.message + '</div>';
                    statsDiv.textContent = '';
                });
        }
    </script>
</body>
</html>`;
}

// Personal data and access keys belong only in encrypted Worker bindings.
const privateHeaders = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

function privateResponse(body, status = 200, type = 'text/plain; charset=utf-8') {
  return new Response(body, { status, headers: { ...privateHeaders, 'Content-Type': type } });
}

async function privateTokenMatches(supplied, expected) {
  if (typeof expected !== 'string' || expected.length < 32 || !supplied || supplied.length > 1024) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([supplied, expected].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))));
  const left = new Uint8Array(a), right = new Uint8Array(b);
  let different = 0;
  for (let i = 0; i < left.length; i++) different |= left[i] ^ right[i];
  return different === 0;
}

function readPrivateEvents(raw) {
  const events = JSON.parse(raw);
  if (!Array.isArray(events) || events.length > 200) throw new Error('Invalid config');
  const ids = new Set();
  for (const event of events) {
    if (!event || !/^[a-z0-9-]{1,64}$/.test(event.id) || ids.has(event.id) ||
        typeof event.title !== 'string' || !event.title.trim() || event.title.length > 120 ||
        /[\u0000-\u001f\u007f]/.test(event.title) || !/^\d{4}-\d{2}-\d{2}$/.test(event.date)) throw new Error('Invalid config');
    const parsed = new Date(event.date + 'T00:00:00Z');
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== event.date) throw new Error('Invalid date');
    if (event.date < '1900-01-01' || event.date > '2100-12-31' ||
        !['yearly', 'none'].includes(event.repeat ?? 'yearly') ||
        (event.dailyCount !== undefined && typeof event.dailyCount !== 'boolean') ||
        (event.deleted !== undefined && typeof event.deleted !== 'boolean') ||
        (event.sequence !== undefined && (!Number.isInteger(event.sequence) || event.sequence < 0))) throw new Error('Invalid event');
    ids.add(event.id);
  }
  return events.map(({ id, title, date, repeat = 'yearly', dailyCount = repeat !== 'none', deleted = false, sequence = 0, updated }) =>
    ({ id, title: title.trim(), date, repeat, dailyCount, deleted, sequence, updated: /^\d{8}T\d{6}Z$/.test(updated || '') ? updated : '20260101T000000Z' }));
}

async function loadPrivateState(env) {
  if (!env.CALENDAR_DB) return { events: readPrivateEvents(env.ANNIVERSARIES_JSON || '[]'), revision: 0, editable: false };
  const db = env.CALENDAR_DB;
  await db.prepare('CREATE TABLE IF NOT EXISTS private_calendar (id INTEGER PRIMARY KEY CHECK (id = 1), events TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0)').run();
  // One-time seed; INSERT OR IGNORE never overwrites edits or resurrects removed events.
  await db.prepare('INSERT OR IGNORE INTO private_calendar (id, events, revision) VALUES (1, ?, 0)')
    .bind(JSON.stringify(readPrivateEvents(env.ANNIVERSARIES_JSON || '[]'))).run();
  const row = await db.prepare('SELECT events, revision FROM private_calendar WHERE id = 1').first();
  return { events: readPrivateEvents(row.events), revision: row.revision, editable: true };
}

async function updateCalendarState(request, state, persist) {
  if (!state.editable) return privateResponse('Editing unavailable', 503);
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return privateResponse('JSON required', 415);
  if (Number(request.headers.get('Content-Length')) > 8192) return privateResponse('Request too large', 413);
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 8192) return privateResponse('Request too large', 413);
  let change, events = state.events.map(event => ({ ...event }));
  try {
    change = JSON.parse(raw);
    if (!Number.isInteger(change.revision)) throw new Error('Missing revision');
    const index = events.findIndex(event => event.id === change.id);
    const updated = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    if (change.action === 'save') {
      if (change.id && index < 0) throw new Error('Unknown event');
      const old = index >= 0 ? events[index] : null;
      const event = readPrivateEvents(JSON.stringify([{ id: old?.id || crypto.randomUUID(), title: change.title, date: change.date,
        repeat: change.repeat, dailyCount: change.dailyCount ?? old?.dailyCount, sequence: (old?.sequence || 0) + 1, updated, deleted: false }]))[0];
      if (old) events[index] = event; else events.push(event);
    } else if (change.action === 'remove' || change.action === 'restore') {
      if (index < 0) throw new Error('Unknown event');
      events[index] = { ...events[index], deleted: change.action === 'remove', sequence: events[index].sequence + 1, updated };
    } else throw new Error('Unknown action');
    events = readPrivateEvents(JSON.stringify(events));
  } catch { return privateResponse('Invalid event data', 400); }
  if (change.revision !== state.revision) return privateResponse('Calendar changed; reload before saving', 409);
  if (!await persist(events, state.revision)) return privateResponse('Calendar changed; reload before saving', 409);
  return privateStateResponse({ events, revision: state.revision + 1, editable: true });
}

function privateStateResponse(state, head = false) {
  const today = privateToday();
  return privateResponse(head ? null : JSON.stringify({ today, revision: state.revision, editable: state.editable,
    events: privateEventDetails(state.events.filter(event => !event.deleted), today),
    trash: state.events.filter(event => event.deleted) }), 200, 'application/json; charset=utf-8');
}

function privateToday(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function privateEventDetails(events, today) {
  const day = value => Date.parse(value + 'T00:00:00Z');
  return events.map(event => {
    if (event.repeat === 'none') return { ...event, elapsedDays: Math.floor((day(today) - day(event.date)) / 86400000),
      nextDate: event.date >= today ? event.date : null, nextAnniversary: null,
      daysUntil: Math.floor((day(event.date) - day(today)) / 86400000) };
    let year = Math.max(Number(today.slice(0, 4)), Number(event.date.slice(0, 4)) + 1);
    let next;
    do {
      next = String(year) + event.date.slice(4);
      const valid = new Date(day(next)).toISOString().slice(0, 10) === next;
      if (valid && next >= today) break;
      year++;
    } while (year < 10000);
    return { ...event, elapsedDays: Math.floor((day(today) - day(event.date)) / 86400000), nextDate: next,
      nextAnniversary: year - Number(event.date.slice(0, 4)), daysUntil: Math.floor((day(next) - day(today)) / 86400000) };
  });
}

function privateICS(events, icons = false) {
  const escape = value => value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Private Anniversary Calendar//ZH', 'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:我的纪念日', 'X-WR-TIMEZONE:Asia/Shanghai', 'REFRESH-INTERVAL;VALUE=DURATION:PT12H'];
  for (const event of events) {
    const end = new Date(Date.parse(event.date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
    const title = icons ? '❤️ ' + event.title : event.title.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]/gu, '').trim();
    lines.push('BEGIN:VEVENT', 'UID:' + event.id + '@private-anniversary', 'DTSTAMP:' + (event.updated || '20260101T000000Z'),
      'LAST-MODIFIED:' + (event.updated || '20260101T000000Z'), 'SEQUENCE:' + (event.sequence || 0),
      'DTSTART;VALUE=DATE:' + event.date.replace(/-/g, ''), 'DTEND;VALUE=DATE:' + end.replace(/-/g, ''),
      ...(event.repeat === 'none' ? [] : ['RRULE:FREQ=YEARLY']), ...(event.deleted ? ['STATUS:CANCELLED'] : []),
      'SUMMARY:' + escape(title || '纪念日'),
      'DESCRIPTION:' + escape('纪念起始日：' + event.date + (event.repeat === 'none' ? '（公历），不重复。' : '（公历），每年同日纪念。')),
      'CLASS:PRIVATE', 'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  // RFC 5545 folds at 75 octets, without splitting UTF-8 characters.
  return lines.map(line => {
    let result = '', width = 0;
    for (const char of line) {
      const point = char.codePointAt(0);
      const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
      if (width + size > 75) { result += '\r\n '; width = 1; }
      result += char; width += size;
    }
    return result;
  }).join('\r\n') + '\r\n';
}

function privateCalendarHTML(visitor = false) {
  return String.raw`<!doctype html>
<html lang="zh-CN" data-edition="${visitor ? 'visitor' : 'personal'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#fcf9f7">
  <title>日子 · 日历</title>
  <style>
:root {
  color-scheme: light;
  --paper:#fcf9f7; --ink:#392b35; --muted:#766771; --line:#ede3e3;
  --rose:#a83e5d; --blush:#fbedef; --shadow:0 6px 22px #75495308;
  --serif:"Songti SC", "STSong", "Noto Serif CJK SC", serif;
}
* { box-sizing:border-box }
[hidden] { display:none !important }
body { margin:0; background:var(--paper); color:var(--ink); font:15px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; -webkit-font-smoothing:antialiased }
h1,h2,h3,p,fieldset,legend { margin:0; padding:0; border:0 }
h1,h2,h3 { line-height:1.38; font-weight:650 }
h1 { font-size:24px } h2 { font-size:20px } h3 { font-size:18px }
p,.muted { color:var(--muted) }
button,select,input { font:inherit; color:inherit; margin:0; max-width:100%; min-width:0; accent-color:var(--rose) }
button,summary,label:has(input[type=checkbox]),label:has(input[type=radio]),select { cursor:pointer; -webkit-tap-highlight-color:transparent }
button { display:inline-flex; align-items:center; justify-content:center; gap:7px; border:none; background:none; padding:0; font-weight:550; white-space:nowrap; transition:background .16s,color .16s }
button:disabled { opacity:.55; cursor:default }
:focus-visible { outline:3px solid #bb567991; outline-offset:3px }
input:not([type=radio],[type=checkbox]),select { display:block; width:100%; border:1px solid #e5d9da; background:white; border-radius:12px; height:46px; padding:0 13px; font-size:15px }
input::placeholder { color:#978990 }
input:not([type=radio],[type=checkbox]):focus,select:focus { border-color:#bf6b82; outline:3px solid #faebef; outline-offset:0 }
input[type=date] { min-width:0; appearance:none; -webkit-appearance:none }
input::-webkit-date-and-time-value { text-align:left }
label,legend { display:block; font-size:14px; font-weight:550; margin:22px 0 9px }
.btn { padding:0 18px; height:44px; border-radius:12px; font-size:14px }
.primary { color:#fff; background:var(--rose); box-shadow:0 3px 8px #a83e5d17 }
.light { background:white; border:1px solid var(--line); color:#6a5560 }
.full { width:100%; height:48px; font-size:16px; margin-top:20px }
.text-btn { color:var(--rose); min-height:44px }
.icon { fill:none; stroke:currentColor; stroke-width:1.85; stroke-linecap:round; stroke-linejoin:round; width:1.22em; height:1.22em; flex:none }
.icon-btn { width:42px; height:42px; border-radius:12px; flex:none; color:var(--muted) }
.close { transform:rotate(45deg); font-size:20px }
.with-icon { position:relative }
.with-icon input:not([type=radio],[type=checkbox]) { padding-right:46px }
.with-icon button { position:absolute; top:50%; transform:translateY(-50%); right:2px }
[aria-pressed=false] .slash { display:none }
.wrap { width:min(1080px,100% - 88px); margin-inline:auto }
.bar,.brand,nav,.note,#private-note,.toolbar,.event-top,.event-bottom,.actions,.editor-heading,.trash-row,summary { display:flex; align-items:center }
.bar { height:92px; justify-content:space-between; position:relative }
.brand { font-size:23px; font-weight:700; letter-spacing:.045em; gap:10px }
.brand svg { width:35px; height:35px; color:var(--rose) }
.brand span { border-left:1px solid #e2d4d5; padding-left:13px; margin-left:3px; font-size:14px; font-weight:450; color:var(--muted); line-height:1.25 }
nav { position:absolute; left:50%; transform:translateX(-50%); background:#f2eaea; padding:4px; border-radius:14px }
nav button { padding:0 22px; height:37px; border-radius:11px; color:var(--muted); font-size:14px }
nav [aria-current] { background:white; box-shadow:0 1px 5px #65304010; color:var(--rose) }
#lock { height:39px; padding:0 14px }
#private-note,.note { font-size:13px; gap:6px }
#login { display:grid; grid-template-columns:1.06fr 1fr; max-width:984px; min-height:528px; margin:clamp(20px,calc((100svh - 700px)/2),152px) auto 48px; background:white; box-shadow:0 16px 60px #6923340b,0 2px 8px #58343e06; border-radius:30px; overflow:hidden; border:1px solid var(--line) }
.art-defs,.scene { position:absolute; pointer-events:none }
.scene { bottom:0; height:100%; right:0 }
.story,.banner { position:relative; overflow:hidden; background:#faeae5 }
.story .scene { height:75%; right:50%; transform:translateX(50%); width:auto }
.story h1 { position:relative; font:700 clamp(33px,3vw,44px)/1.5 var(--serif); color:#67394a; letter-spacing:.07em; margin:11% 0 0 11% }
.login-card { align-self:center; padding:50px clamp(36px,5vw,70px) }
.login-card h2 { font-size:29px; margin-bottom:9px }
.login-card label { margin-top:35px }
.login-card #key { height:50px }
.login-card .note { justify-content:center; margin-top:22px }
.login-card .btn { gap:12px }
.error:not(:empty) { margin-top:10px; font-size:14px; color:#ac3046 }
#protected { padding-bottom:calc(55px + env(safe-area-inset-bottom)) }
.banner { isolation:isolate; display:flex; align-items:center; min-height:222px; border-radius:24px; background:#f9e5e1 }
.banner .scene { z-index:-2; height:auto; width:59%; bottom:-3% }
.banner::before { content:""; position:absolute; inset:0; z-index:-1; background:linear-gradient(90deg,#f9e5e1 41%,#f9e5e100 68%) }
.highlight { width:58%; padding:32px 0 32px 4.3% }
#today { color:#805263; font-size:14px }
#upcoming { margin:17px 0 8px; color:#5a3143; font:700 32px/1.4 var(--serif); white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
#countdown { color:#743e51; font-size:15px }
#countdown strong { color:var(--rose); font-size:23px; font-weight:650; line-height:1; font-variant-numeric:tabular-nums }
.toolbar { gap:14px; margin:34px 0 19px }
.toolbar h1 { flex:1; display:flex; align-items:center; gap:10px }
.badge { display:inline-block; background:#f1e9e9; color:#795967; border-radius:8px; padding:2px 8px; font:600 13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif; text-align:center }
.search { margin:0; width:224px; font-weight:400 }
.search .icon { position:absolute; top:50%; transform:translateY(-50%); left:14px; color:var(--muted) }
.search #event-search { height:44px; padding:0 12px 0 40px; font-size:14px; appearance:none }
#events,.subscription-grid,.pair,.choices { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:20px }
.panel { background:white; border-radius:20px; border:1px solid var(--line); box-shadow:var(--shadow) }
.event-card { padding:23px 25px 21px; --cal-bg:#fff0ef; --cal-ink:#a9405c; --cal-top:#f1adab }
.event-card:nth-child(4n+2) { --cal-bg:#f3effb; --cal-ink:#745399; --cal-top:#c7b0e0 }
.event-card:nth-child(4n+3) { --cal-bg:#eaf5f1; --cal-ink:#37675e; --cal-top:#95c4b0 }
.event-card:nth-child(4n+4) { --cal-bg:#fff2df; --cal-ink:#97592d; --cal-top:#eab37b }
.event-top { gap:14px }
.event-top time { position:relative; flex:none; text-align:center; width:52px; line-height:1.1; border-radius:12px; color:var(--cal-ink); background:var(--cal-bg); border-top:7px solid var(--cal-top); padding:5px 0 6px; font-size:12px; font-weight:550; font-variant-numeric:tabular-nums }
.event-top time::before,.event-top time::after { content:""; position:absolute; top:-10px; left:12px; width:4px; height:8px; border-radius:4px; background:var(--cal-ink) }
.event-top time::after { left:auto; right:12px }
.event-top b { display:block; font-size:22px }
.event-name { flex:1; min-width:0; overflow-wrap:anywhere }
.event-date { font-size:13px; margin-top:4px }
.edit { align-self:flex-start; margin:-7px -9px 0 0 }
.event-bottom { justify-content:space-between; flex-wrap:wrap; border-top:1px solid #f3ecec; margin-top:19px; padding-top:16px; gap:7px 14px }
.count { font-size:14px; white-space:nowrap }
.count strong { margin:0 5px; font-size:32px; letter-spacing:-.035em; font-weight:600; color:var(--ink); line-height:1.2; font-variant-numeric:tabular-nums }
.next-date { font-size:13px; color:var(--cal-ink) }
.empty { padding:36px 16px; text-align:center }
#read-only { margin-top:14px }
details { margin-top:20px; font-size:14px; color:var(--muted) }
summary { width:fit-content; min-height:44px; gap:8px; font-weight:550; list-style:none }
summary::-webkit-details-marker { display:none }
summary::after { content:""; width:6px; height:6px; border:solid currentColor; border-width:0 1.6px 1.6px 0; transform:rotate(45deg); margin:-3px 4px 0 }
details[open] summary::after { transform:rotate(225deg); margin-top:4px }
.trash-row { gap:12px; padding:10px 0; justify-content:space-between; border-top:1px solid var(--line); overflow-wrap:anywhere }
.trash-row button { flex:none }
body:has(dialog[open]) { overflow:hidden }
dialog { width:min(460px,100% - 32px); padding:28px; border:0; border-radius:24px; color:var(--ink); box-shadow:0 14px 70px #572b3b2a }
dialog::backdrop { background:#38243054; backdrop-filter:blur(4px) }
.editor-heading { justify-content:space-between; margin:-6px -8px 0 0 }
.pair { gap:12px; grid-template-columns:1.3fr 1fr }
.pair>div,fieldset { min-width:0 }
dialog .note,#range-hint { margin-top:9px }
.actions { margin-top:25px; justify-content:space-between; gap:12px }
#save-event { margin-left:auto }
#remove-event { font-size:14px }
#subscribe { padding-top:22px }
#subscribe-title { margin-bottom:6px }
.subscription-grid { margin-top:26px; gap:24px; align-items:start }
.subscription-grid .panel { padding:30px }
.choices { gap:10px; margin:22px 0 }
.choices label { margin:0; border:1px solid var(--line); display:flex; align-items:center; gap:9px; border-radius:12px; min-height:48px; padding:9px 14px; font-weight:450 }
.choices input { width:17px; height:17px; flex:none }
.choices label:has(:checked) { background:#fff7f7; border-color:#e6bdc8; color:#812d47 }
.segmented { display:flex; padding:4px; border-radius:12px; background:#f6f0f0 }
.segmented label { position:relative; margin:0; flex:1; text-align:center }
.segmented span { display:block; padding:8px; border-radius:9px; color:var(--muted) }
.segmented input { position:absolute; inset:0; opacity:0; cursor:pointer; width:100%; height:100% }
.segmented :checked+span { background:white; color:var(--rose); box-shadow:0 1px 5px #65304010 }
.segmented :focus-visible+span { outline:2px solid var(--rose) }
.subscribe-link ol { padding-left:20px; line-height:1.9; margin:20px 0 30px }
.subscribe-link .note { margin-bottom:10px }
.subscribe-link details { border-top:1px solid var(--line); padding-top:12px }
#message:not(:empty) { position:fixed; z-index:3; bottom:calc(24px + env(safe-area-inset-bottom)); left:50%; transform:translateX(-50%); width:max-content; max-width:90%; text-align:center; padding:12px 22px; background:#422c38; border-radius:15px; font-size:14px; color:#fff; box-shadow:0 4px 12px #48213125; pointer-events:none }
@media(hover:hover) {
  .primary:enabled:hover { background:#8f304e }
  .light:enabled:hover,.icon-btn:enabled:hover { background:var(--blush); color:var(--rose) }
  nav button:hover,summary:hover { color:var(--rose) }
  .text-btn:hover { text-decoration:underline }
}
@media(max-width:960px) {
  .wrap { width:calc(100% - 52px) }
  .banner { min-height:202px }
  .banner .scene { width:63%; bottom:0 }
  .banner::before { background:linear-gradient(90deg,#f9e5e1 37%,#f9e5e100 70%) }
  .event-card,.subscription-grid .panel { padding:20px }
  .event-top { gap:11px }
  .event-bottom { align-items:baseline }
  .choices label { padding:9px; gap:6px; font-size:13px }
  .next-date { flex-basis:100% }
  .story .scene { height:66% }
  #login { min-height:470px }
}
@media(max-width:740px) {
  .wrap { width:min(540px,100% - 36px) }
  .bar { height:auto; min-height:72px; flex-wrap:wrap; padding-block:16px; row-gap:15px }
  .brand { font-size:21px; gap:8px }
  .brand svg { width:31px; height:31px }
  .brand span { font-size:13px; padding-left:10px }
  nav { position:static; transform:none; order:3; width:100% }
  nav button { flex:1; height:36px }
  #lock { height:36px }
  #login { grid-template-columns:100%; margin:8px 0 28px; border-radius:24px }
  .birds { transform:translate(132px,-34px) }
  .story { height:clamp(185px,54vw,255px) }
  .story h1 { font-size:clamp(22px,5.9vw,30px); margin:6% 0 0 7%; letter-spacing:.035em }
  .story .scene { height:auto; width:108%; min-width:342px; right:-5%; transform:none; bottom:-5% }
  .login-card { padding:27px clamp(21px,6vw,34px) 26px }
  .login-card h2 { font-size:23px; margin-bottom:6px }
  .login-card label { margin-top:24px }
  .login-card .note { margin-top:18px }
  .banner { min-height:176px; border-radius:19px }
  .banner .scene { width:76%; right:-11%; bottom:0 }
  .banner::before { background:linear-gradient(90deg,#f9e5e1 35%,#f9e5e100 70%),linear-gradient(#f9e5e1 0%,#f9e5e100 48%) }
  .highlight { width:62%; padding:22px 0 25px 20px }
  #today { font-size:12px }
  #upcoming { margin:12px 0 6px; font-size:24px }
  #countdown { font-size:13px; text-wrap:balance }
  #countdown strong { font-size:19px }
  .toolbar { flex-wrap:wrap; gap:14px; margin:24px 0 15px }
  h1,h2 { font-size:20px }
  .toolbar h1 { gap:6px }
  .toolbar .btn { height:40px; padding:0 12px; gap:4px }
  .search { width:100%; order:3 }
  #events,.subscription-grid { grid-template-columns:100%; gap:14px }
  .event-card { padding:20px 19px; border-radius:17px }
  .event-bottom { margin-top:16px; padding-top:14px; align-items:center }
  .count strong { font-size:28px }
  .next-date { flex-basis:auto; font-size:12px }
  .event-name h3 { font-size:17px }
  .event-date { font-size:12px }
  #subscribe { padding-top:8px }
  #subscribe-title { font-size:23px }
  .subscription-grid { margin-top:18px }
  input:not([type=radio],[type=checkbox]),select,.search #event-search { font-size:16px }
  dialog { margin:auto auto 0; width:100%; max-width:100%; max-height:95dvh; border-radius:24px 24px 0 0; padding:24px 20px calc(23px + env(safe-area-inset-bottom)) }
  .pair { grid-template-columns:minmax(0,1.45fr) minmax(0,1fr) }
}
@media(max-width:380px) {
  .wrap { width:calc(100% - 26px) }
  .story .scene { right:50%; transform:translateX(50%) }
  .toolbar { gap:10px }
  .toolbar h1 { font-size:18px }
  .toolbar .btn { font-size:13px; padding:0 10px }
  .highlight { padding-left:14px }
  #upcoming { font-size:21px }
  .pair { grid-template-columns:1fr }
  .choices { gap:6px }
  .choices label { padding:8px 5px; gap:5px; font-size:12px }
  .actions .btn { font-size:13px; padding:0 11px }
  .event-card,.subscription-grid .panel { padding:17px 14px }
}
@media(prefers-reduced-motion:reduce) { button { transition:none } }
/* Calendar: the weekend and repeat markers never depend on the device time zone. */
#calendar { --gold:#99601d; --jade:#27735c; padding-top:8px }
.month-layout { display:grid; grid-template-columns:minmax(0,2.16fr) minmax(290px,1fr); gap:22px; align-items:start }
.month-panel { min-width:0; padding:20px 22px 16px }
.month-bar,.month-nav,.period,.day-heading,.month-key,.month-key span,.event-link { display:flex; align-items:center }
.month-bar,.day-heading { justify-content:space-between }
.period select { appearance:none; background:transparent; font-size:21px; font-weight:650; width:auto; padding:0 4px; border-color:transparent; text-align:center }
.period select:focus { border-color:var(--line) }
.month-nav .btn { height:36px; padding:0 14px; color:var(--rose) }
.weekdays,#month-grid { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:4px; text-align:center }
.weekdays { margin:16px 0 10px; font-size:13px; color:var(--muted) }
.weekdays span:nth-last-child(-n+2),.day-cell.weekend { color:var(--rose) }
.day-cell { height:82px; position:relative; flex-direction:column; gap:1px; border:1px solid transparent; border-radius:13px; font-size:17px; font-weight:550; padding:3px 2px; line-height:1.35 }
.day-cell b { font:inherit; min-width:29px; height:29px; line-height:29px; border-radius:50% }
.day-cell[aria-current=date] b { background:var(--rose); color:#fff }
.day-cell[aria-pressed=true] { background:#fff2f3; border-color:#d896a7 }
.day-cell small,.day-cell em { font-size:12px; font-weight:400; height:17px; width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--muted) }
.day-cell small.festival,.month-key span:nth-child(2),.day-tag.festival { color:var(--gold) }
.day-cell small.term,.month-key span:nth-child(3),.day-tag.term,.schedule { color:var(--jade) }
.day-cell em { color:var(--rose); font-style:normal; font-weight:550; padding:0 2px }
.day-cell.has-events:not([aria-pressed=true]) { background:#fdf6f6 }
.schedule { position:absolute; right:6%; top:7px; font:500 11px/1.3 -apple-system,BlinkMacSystemFont,sans-serif }
.schedule.work { color:#775a97 }
.month-key { gap:20px; padding:15px 5px 1px; border-top:1px solid var(--line); margin-top:12px; color:var(--rose); font-size:12px }
.month-key span { gap:6px }
.month-key span::before { content:""; width:7px; height:7px; border-radius:50%; background:currentColor }
#month-retry { margin-left:auto; text-decoration:underline }
.agenda { display:grid; gap:18px; min-width:0 }
.agenda .panel { padding:22px; min-width:0 }
.day-info { background:linear-gradient(145deg,#fff1ee,white 64%) }
.day-heading h2 { font-size:21px; color:#69374a }
#date-add { border-radius:50%; background:var(--rose); color:white; width:36px; height:36px }
#day-lunar,.agenda p { font-size:13px }
#day-items,#month-events { margin-top:16px }
.month-list h3 { font-size:16px }
.month-list .badge { margin-left:5px; vertical-align:1px }
.event-link,.day-entry { display:flex; align-items:center; gap:10px; width:100%; font-size:14px; text-align:left; padding:10px 0; min-height:44px; line-height:1.55; white-space:normal; font-weight:500; overflow-wrap:anywhere }
.event-link,button.day-entry { justify-content:flex-start }
.event-link+.event-link,.day-entry+.day-entry { border-top:1px solid #f2e9e9 }
.event-link time,.day-tag { color:var(--rose); background:var(--blush); padding:4px 8px; border-radius:8px; font-size:12px; font-weight:550; flex:none; font-variant-numeric:tabular-nums }
.day-tag.festival { background:#fcf0dc }
.day-tag.term { background:#e4f4ed }
.day-entry .icon,.event-link .icon { margin-left:auto; color:var(--muted); width:16px }
.event-link[aria-current] { color:var(--rose) }
@media(hover:hover) { .day-cell:not([aria-pressed=true]):hover,.period select:hover { background:var(--blush) } .event-link:hover,button.day-entry:hover { color:var(--rose) } }
@media(max-width:960px) {
  .month-layout { grid-template-columns:minmax(0,1fr) 245px; gap:14px }
  .agenda .panel,.month-panel { padding:15px }
  .day-cell { height:72px }
  .day-heading h2 { font-size:18px }
  .schedule { font-size:10px; top:4px; right:4px }
  .period select { font-size:18px }
  .bar nav button { padding-inline:16px }
}
@media(max-width:740px) {
  #calendar { padding-top:0 }
  .month-layout { grid-template-columns:100%; gap:14px }
  .month-panel { padding:10px 9px 13px; border-radius:18px }
  .agenda { gap:14px }
  .agenda .panel { padding:18px }
  .month-bar { padding-left:4px }
  .weekdays { margin:9px 0 6px }
  .month-key { padding:12px 6px 0; margin-top:9px; gap:13px }
  .month-nav .btn { padding:0 10px }
  .period select { font-size:17px; padding-inline:2px }
  .weekdays,#month-grid { gap:2px }
  .day-cell { height:60px; border-radius:10px; font-size:15px; padding:1px 0; gap:1px }
  .day-cell b { min-width:23px; height:23px; line-height:23px }
  .day-cell small { font-size:11px; height:15px; text-overflow:clip }
  .day-cell em { width:5px; height:5px; color:transparent; padding:0; font-size:0; margin-top:2px }
  .has-events em { background:var(--rose); border-radius:50% }
  .schedule { right:1px; top:1px; font-size:9px }
  #day-items,#month-events { margin-top:10px }
  .bar nav button { padding-inline:6px }
}
@media(max-width:380px) {
  .month-panel { padding-inline:5px }
  .month-nav .icon-btn { width:36px }
  .day-cell small { font-size:10px }
  .period select { font-size:16px }
  .month-key { gap:9px; font-size:11px }
}
  </style>
</head>
<body>
<svg xmlns="http://www.w3.org/2000/svg" class="art-defs" width="0" height="0" aria-hidden="true">
  <defs>
    <linearGradient id="sky" x2="0" y2="1">
      <stop stop-color="#faeae5"/><stop offset=".44" stop-color="#f9d0c5"/><stop offset=".67" stop-color="#ffe6c2"/><stop offset="1" stop-color="#efa8a8"/>
    </linearGradient>
    <linearGradient id="lake" x2="0" y2="1"><stop stop-color="#ffdeb9"/><stop offset="1" stop-color="#df94a5"/></linearGradient>
    <linearGradient id="hill" x2="0" y2="1"><stop stop-color="#ac6079"/><stop offset="1" stop-color="#773f62"/></linearGradient>
    <g id="flower"><path d="M0 1q1 6-3 17m3-9q-6-1-7-5 5 0 7 5m-2 5q1-5 7-6-1 4-7 6" fill="#efa5a9" stroke="#eea0aa" stroke-width="1.2"/>
      <path fill="currentColor" d="M0 0C-11 4-9-7-3-4-7-11 3-13 2-6 9-13 12-2 5-2 12 3 4 8 2 3-1 11-7 4 0 0"/><circle r="2.3" cy="-1.8" fill="#ffc375"/></g>
    <path id="spark" d="M0-8Q1 0 6 0 0 1 0 8-1 0-6 0 0-1 0-8" fill="#fffce2"/>
    <g id="bunny">
      <path d="M-11-44C-29-82-10-83-6-49L-2-50C-4-85 13-80 7-48 23-42 24-24 13-21 28-6 19 4 5 4H-9C-27 4-23-13-16-22-26-30-24-39-11-44" fill="currentColor"/>
      <path d="M-12-49q-9-25-5-23 4 1 8 22m9-1q1-26 5-22 2 3-2 23" fill="#f2b4b2"/>
      <circle cx="-8" cy="-6" r="7.4" fill="#fffafa"/>
    </g>
    <g id="vista">
      <path fill="url(#sky)" d="M0 0H720V400H0z"/>
      <circle cx="346" cy="229" r="121" fill="#fff0ca" opacity=".24"/><circle cx="346" cy="229" r="86" fill="#ffebc3" opacity=".6"/>
      <circle cx="346" cy="229" r="64" fill="#fff9d8"/>
      <g fill="#fff6e8" opacity=".72">
        <path d="M-15 165q20-20 62-18 38-42 78-9 25-3 41 12 32-2 55 15Z"/>
        <path d="M472 124q24-12 58-10 17-20 37-12 34-39 71 2 46-3 69 20Z"/>
        <path d="M432 172q20-11 41-7 24-24 50-4 34 1 47 11Z"/>
      </g>
      <path class="birds" d="M245 112q8-3 14 5 0-10 10-13m13 32q6-1 9 4 1-7 7-9m-78-3q6-2 10 4 1-7 7-10" stroke="#ad6976" stroke-width="2.6" stroke-linecap="round" fill="none"/>
      <use href="#spark" x="408" y="88"/><use href="#spark" x="175" y="99"/><use href="#spark" x="652" y="158"/>
      <path fill="#f1b6b2" d="M0 218Q65 157 151 214T298 237Q351 217 418 226C488 227 519 162 601 194Q672 223 720 187V310H0Z"/>
      <path fill="#db909d" d="M0 185C117 171 203 272 333 258 473 240 509 209 556 221 620 238 672 191 720 193V295H0Z"/>
      <path fill="url(#lake)" d="M0 259H720V400H0z"/>
      <path fill="#bd738b" d="M0 210Q61 207 156 246L260 264 109 274 0 289ZM720 205C628 200 550 266 421 265L720 290Z"/>
      <g stroke-linecap="round" fill="none">
        <path d="M304 262h97m-75 6h46m-58 7h67m-92 6h35m10 0h28m16 0h20m-76 7h35m-50 9h42m4 8h46m-112 3h32m-10 12h79" stroke="#fff6d4" stroke-width="3.7"/>
        <path d="M110 290h73m26-16h24m-14 23h53m127-18h58m-18 14h70m-182 42h37m-178-21h38" stroke="#ffe2c8" stroke-width="2.4"/>
      </g>
      <path fill="#c87a90" d="M0 263Q160 276 328 374Q586 254 720 251V400H0Z"/>
      <path fill="url(#hill)" d="M0 286Q108 275 265 338C378 381 415 319 531 324Q636 319 720 278V400H0Z"/>
      <ellipse cx="476" cy="343" rx="60" ry="6.8" fill="#824764" opacity=".43"/>
      <use href="#bunny" transform="translate(455 337) scale(-1.08 1.08) rotate(-6)" color="#ffe1c1"/>
      <use href="#bunny" transform="translate(493 339) scale(.9) rotate(-8)" color="#fff9ef"/>
      <path fill="#c54d6b" d="M477 253C452 235 472 227 477 239 486 226 500 238 477 253"/>
      <g fill="#ffc5ad"><circle cx="383" cy="357" r="3"/><circle cx="571" cy="334" r="2.6"/><circle cx="602" cy="346" r="3"/><circle cx="165" cy="346" r="2.6"/><circle cx="269" cy="365" r="3"/></g>
      <g color="#ffc4bc"><use href="#flower" transform="translate(154 314) rotate(-18) scale(1.4)"/><use href="#flower" x="560" y="339"/><use href="#flower" x="408" y="353"/><use href="#flower" transform="translate(621 316) rotate(-16) scale(1.7)"/><use href="#flower" x="304" y="378"/></g>
      <g color="#fff2dd"><use href="#flower" x="173" y="331"/><use href="#flower" x="251" y="353"/><use href="#flower" transform="translate(599 324) rotate(32) scale(1.2)"/><use href="#flower" transform="translate(369 365) rotate(-14) scale(1.3)"/></g>
      <path fill="#74405f" d="M0 339Q73 310 214 400H0ZM436 400Q593 366 720 311V400Z"/>
    </g>
  </defs>
</svg>
<svg width="0" height="0" class="art-defs" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <path id="i-lock" d="M6 10V7a6 6 0 0 1 12 0v3M5 10h14q2 0 2 2v8q0 2-2 2H5q-2 0-2-2v-8q0-2 2-2ZM12 15v2"/>
    <g id="i-eye"><path d="M2 12Q12-4 22 12 12 28 2 12Z"/><circle cx="12" cy="12" r="3.4"/></g>
    <path id="i-plus" d="M5 12h14M12 5v14"/>
    <path id="i-trash" d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7"/>
    <path id="i-pen" d="m15 5 4 4M3 21l1-5L17 3q1-1 2 0l2 2q1 1 0 2L8 20Z"/>
    <path id="i-arrow" d="M3 12h17m-6-6 6 6-6 6"/>
  </defs>
</svg>
<header class="bar wrap">
  <div class="brand"><svg viewBox="0 0 40 40" aria-hidden="true"><rect x="2" y="5" width="36" height="33" rx="10" fill="currentColor"/><path stroke="#fff1ec" d="M3 15h34M12 2v8m16-8v8" stroke-width="3.5" stroke-linecap="round"/><path fill="#fff6f1" d="M20 32C1 20 18 15 20 23 23 15 39 20 20 32"/></svg>日子<span>日历</span></div>
  <nav id="app-nav" aria-label="日历页面" hidden>
    <button id="show-memories" aria-controls="memories" aria-current="page">纪念日</button>
    <button id="show-calendar" aria-controls="calendar">日历</button>
    <button id="show-subscribe" aria-controls="subscribe">订阅设置</button>
  </nav>
  <button id="lock" class="btn light" hidden><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-lock"/></svg>锁定</button>
  <div id="private-note" class="muted" ${visitor ? 'hidden' : ''}><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-lock"/></svg>已锁定</div>
</header>
<main class="wrap">
  <div id="visitor-start" class="panel empty" ${visitor ? '' : 'hidden'}>
    <p id="visitor-status" role="status">正在打开日历…</p>
    <button id="visitor-retry" class="text-btn" hidden>重新加载</button>
  </div>
  <section id="login" aria-labelledby="welcome-title" ${visitor ? 'hidden' : ''}>
    <div class="story">
      <svg class="scene" viewBox="0 0 720 400" aria-hidden="true"><use href="#vista"/></svg>
      <h1 id="welcome-title">把重要的日子，<br>好好收藏。</h1>
    </div>
    <div class="login-card">
      <h2>欢迎回来</h2><p>输入访问密钥，打开你的日历。</p>
      <label for="key">访问密钥</label>
      <div class="with-icon">
        <input id="key" type="password" placeholder="请输入访问密钥" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="login-status">
        <button id="toggle-key" class="icon-btn" aria-label="显示密钥" aria-pressed="false"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-eye"/><path class="slash" d="M3 3l18 18"/></svg></button>
      </div>
      <p id="login-status" role="alert" class="error"></p>
      <button id="unlock" class="btn primary full"><span>解锁日历</span><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-arrow"/></svg></button>
      <p class="note"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-lock"/></svg>锁定后，页面会清除访问密钥</p>
    </div>
  </section>
  <div id="protected" hidden>
    <section id="memories" aria-labelledby="memories-title">
      <div class="banner">
        <svg class="scene" viewBox="0 0 720 400" aria-hidden="true"><use href="#vista"/></svg>
        <div class="highlight">
          <p id="today"></p>
          <h2 id="upcoming"></h2>
          <p id="countdown"></p>
        </div>
      </div>
      <div class="toolbar">
        <h1 id="memories-title">我的纪念日 <span id="event-total" class="badge">0</span></h1>
        <label class="with-icon search"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg><input id="event-search" type="search" aria-label="搜索纪念日" placeholder="搜索名称或日期"></label>
        <button id="add-event" class="btn primary"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-plus"/></svg>添加纪念日</button>
      </div>
      <div id="events"></div>
      ${visitor ? '<p class="note" style="margin-top:14px">纪念日独立保存在云端，仅此浏览器可编辑。清除网站数据或更换浏览器后，将无法再编辑原日历。</p>' : ''}
      <template id="event-template">
        <article class="event-card panel">
          <div class="event-top">
            <time><span></span><b></b></time>
            <div class="event-name"><h3></h3><p class="event-date"></p></div>
            <button class="icon-btn edit" title="编辑"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-pen"/></svg></button>
          </div>
          <div class="event-bottom"><p class="count"><span></span><strong></strong>天</p><p class="next-date"></p></div>
        </article>
      </template>
      <p id="search-empty" class="panel empty" role="status" hidden>没有找到匹配的纪念日。<button id="clear-search" class="text-btn">清除搜索</button></p>
      <p id="empty" class="panel empty" hidden>还没有纪念日，点「添加纪念日」记下第一个日子吧。</p>
      <p id="read-only" hidden>当前仅可查看，暂时无法编辑纪念日。</p>
      <details id="recycle">
        <summary><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-trash"/></svg>回收站 <span id="trash-total" class="badge">0</span></summary>
        <div id="trash"></div>
      </details>
    </section>
    <section id="calendar" aria-label="日历" hidden>
      <div class="month-layout">
        <div class="month-panel panel">
          <div class="month-bar">
            <div class="period"><select id="month-year" aria-label="年"></select><select id="month-number" aria-label="月"></select></div>
            <div class="month-nav">
              <button class="icon-btn" id="prev-month" aria-label="上个月"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg></button>
              <button class="btn light" id="month-today">今天</button>
              <button class="icon-btn" id="next-month" aria-label="下个月"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>
            </div>
          </div>
          <div class="weekdays" aria-hidden="true"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
          <div id="month-grid" role="group" aria-label="选择日期"></div>
          <div class="month-key"><span>纪念日</span><span>节日</span><span>节气</span><button id="month-retry" hidden>重试加载节日</button></div>
        </div>
        <div class="agenda">
          <section class="day-info panel" aria-labelledby="day-title">
            <div class="day-heading"><h2 id="day-title"></h2><button id="date-add" class="icon-btn" aria-label="为选中日期添加纪念日" title="添加纪念日"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-plus"/></svg></button></div>
            <p id="day-lunar"></p>
            <div id="day-items" aria-live="polite"></div>
          </section>
          <section class="month-list panel" aria-labelledby="month-list-title">
            <h3 id="month-list-title">本月纪念日 <span id="month-total" class="badge"></span></h3>
            <div id="month-events"></div>
          </section>
        </div>
      </div>
    </section>
    <dialog id="editor" aria-labelledby="editor-title">
      <div class="editor-heading"><h2 id="editor-title">添加纪念日</h2><button class="icon-btn" id="cancel-edit" aria-label="关闭编辑器"><svg class="icon close" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-plus"/></svg></button></div>
      <label for="event-title">名称</label><input id="event-title" maxlength="120" placeholder="例如：第一次旅行 ✈️" autofocus>
      <div class="pair">
        <div><label for="event-date">日期（公历）</label><input id="event-date" type="date" min="1900-01-01" max="2100-12-31"></div>
        <div><label for="event-repeat">重复方式</label><select id="event-repeat"><option value="yearly">每年重复</option><option value="none">不重复</option></select></div>
      </div>
      <p class="note">保存后，已订阅的日历会在下次同步时更新。</p>
      <p id="editor-status" class="error" role="alert"></p>
      <div class="actions"><button id="remove-event" class="text-btn" hidden><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-trash"/></svg>移入回收站</button><button id="save-event" class="btn primary">保存纪念日</button></div>
    </dialog>
    <section id="subscribe" aria-labelledby="subscribe-title" hidden>
      <h1 id="subscribe-title">订阅设置</h1>
      <p>选择日历内容，复制链接到手机或电脑的日历应用。</p>
      <div class="subscription-grid">
        <div class="panel">
          <h2>订阅内容</h2>
          <div class="choices">
            <label><input id="anniversaries" type="checkbox" checked>我的纪念日</label>
            <label><input class="source" type="checkbox" value="holidays" checked>节假日与调休</label>
            <label><input class="source" type="checkbox" value="lunar" checked>农历日历</label>
            <label><input class="source" type="checkbox" value="solar" checked>二十四节气</label>
            <label><input class="source" type="checkbox" value="festivals" checked>普通节日</label>
            <label><input class="source" type="checkbox" value="yiji">宜忌日历</label>
          </div>
          <fieldset><legend>图标样式</legend><div class="segmented">
            <label><input type="radio" name="icons" value="false" checked><span>不带图标</span></label>
            <label><input type="radio" name="icons" value="true"><span>带图标</span></label>
          </div></fieldset>
          <label for="years">公共日历年份 <span class="muted">（可选）</span></label>
          <input id="years" placeholder="默认当年及后两年" maxlength="9" aria-describedby="range-hint">
          <p class="note" id="range-hint">填写单年或连续年份，如 2028 或 2028-2030。</p>
        </div>
        <div class="panel subscribe-link">
          <h2>添加到日历</h2>
          <ol><li>复制下方专属订阅链接。</li><li>在日历应用中选择「添加订阅日历」，粘贴链接。</li></ol>
          <p class="note">${visitor ? '链接仅供订阅，持有者可查看所选内容，请勿公开分享。' : '链接随选项自动更新，包含访问密钥，请勿分享。'}</p>
          <div class="with-icon"><input id="subscription" type="password" aria-label="专属订阅链接" autocomplete="off" readonly spellcheck="false"><button id="toggle-link" class="icon-btn" aria-pressed="false" aria-label="显示链接"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-eye"/><path class="slash" d="M3 3l18 18"/></svg></button></div>
          <p id="subscription-status" class="error" role="alert"></p>
          <button id="copy" class="btn full primary">复制订阅链接</button>
          ${visitor ? '<button id="check-feed" type="button" class="text-btn">检查订阅链接</button><p class="note" role="status" id="feed-result"></p>' : ''}
          <details><summary>关于订阅同步</summary><p>每年重复的纪念日仅在每年同月同日显示；不重复的项目仅在指定日期显示。累计天数只在网页显示。修改订阅选项后，请用新链接重新订阅。${visitor ? '' : '更换密钥后旧链接会失效。'}</p></details>
        </div>
      </div>
    </section>
  </div>
</main>
<p id="message" role="status" aria-live="polite"></p>
<script>
const byId = id => document.getElementById(id);
const editor = byId('editor');
const visitorMode = document.documentElement.dataset.edition === 'visitor';
const apiRoot = visitorMode ? '' : '/private';
let visitorFeedId = '';
let accessKey = '', revision = 0, editingId = null, canEdit = false, saving = false;
let session = new AbortController(), toastTimer;

function notify(text) {
  clearTimeout(toastTimer);
  byId('message').textContent = text;
  toastTimer = setTimeout(() => byId('message').textContent = '', 3200);
}

function setVisible(input, toggle, visible) {
  input.type = visible ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(visible));
}
for (const [input, toggle] of [[byId('key'), byId('toggle-key')], [byId('subscription'), byId('toggle-link')]]) {
  toggle.onclick = () => setVisible(input, toggle, input.type === 'password');
}
function showPage(page) {
  for (const button of byId('app-nav').children) {
    const id = button.getAttribute('aria-controls');
    byId(id).hidden = id !== page;
    if (id === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (page === 'calendar') renderMonth();
  setVisible(byId('subscription'), byId('toggle-link'), false);
  window.scrollTo(0, 0);
}
for (const button of byId('app-nav').children) button.onclick = () => showPage(button.getAttribute('aria-controls'));

// Keep the public day labels separate from the unlocked list of personal events.
let calendarToday = '', selectedDate = '', calendarEvents = [];
const monthCache = new Map();
const pad = number => String(number).padStart(2, '0');
const monthEnd = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const weekText = date => '星期' + '日一二三四五六'[new Date(date).getUTCDay()];
const monthGrid = byId('month-grid');
for (let year = 1900; year <= 2100; year++) byId('month-year').add(new Option(year + '年', year));
for (let n = 1; n <= 12; n++) byId('month-number').add(new Option(n + '月', n));

function monthOccurrences(month) {
  const [year, n] = month.split('-').map(Number);
  const last = month + '-' + pad(monthEnd(year, n));
  const occurrences = new Map();
  for (const event of calendarEvents) {
    const date = event.repeat === 'none' ? event.date : month.slice(0, 4) + event.date.slice(4);
    if (date.slice(0, 7) !== month || date < event.date || date > last) continue;
    if (!occurrences.has(date)) occurrences.set(date, []);
    occurrences.get(date).push(event);
  }
  return occurrences;
}

async function loadMonth(month) {
  const { signal } = session;
  const record = { loading: true };
  monthCache.set(month, record);
  try {
    const response = await fetch(apiRoot + '/month?month=' + month, {
      headers: visitorMode ? {} : { Authorization: 'Bearer ' + accessKey }, signal,
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new Error();
    record.days = await response.json();
  } catch {
    if (signal.aborted) return;
    record.failed = true;
  }
  record.loading = false;
  if (signal.aborted) return;
  if (monthCache.size > 18) monthCache.delete(monthCache.keys().next().value);
  if (!byId('calendar').hidden && selectedDate.startsWith(month)) renderMonth();
}
function dayRow(type, name, tone, event) {
  const editable = event && canEdit;
  const row = document.createElement(editable ? 'button' : 'div');
  const tag = document.createElement('span');
  tag.className = 'day-tag ' + tone;
  tag.textContent = type;
  row.className = 'day-entry';
  row.append(tag, name);
  if (editable) {
    row.setAttribute('aria-label', '编辑 ' + event.title);
    row.append(byId('event-template').content.querySelector('.edit svg').cloneNode(true));
    row.onclick = () => openEditor(event);
  }
  byId('day-items').append(row);
}
function renderAgenda(info, occurrences) {
  const day = info.days?.[selectedDate];
  byId('day-title').textContent = monthDay(selectedDate) + ' · ' + weekText(selectedDate);
  byId('day-lunar').textContent = day ? '农历' + day.lunar : info.loading ? '正在加载节日…' : '节日暂时无法加载';
  byId('date-add').hidden = !canEdit;
  byId('day-items').replaceChildren();
  for (const event of occurrences.get(selectedDate) || []) {
    const years = Number(selectedDate.slice(0, 4)) - Number(event.date.slice(0, 4));
    dayRow(years ? years + ' 周年' : '纪念日', event.title, 'memory', event);
  }
  for (const name of day?.festivals || []) dayRow('节日', name, 'festival');
  if (day?.term) dayRow('节气', day.term, 'term');
  if (day?.schedule) dayRow(day.schedule === '休' ? '放假' : '补班', day.holiday, 'term');
  if (day && !byId('day-items').childElementCount) byId('day-items').textContent = '这一天没有特别安排。';
  const list = byId('month-events');
  list.replaceChildren();
  for (const date of [...occurrences.keys()].sort()) {
    for (const event of occurrences.get(date)) {
      const link = document.createElement('button'), time = document.createElement('time');
      link.className = 'event-link';
      time.dateTime = date;
      time.textContent = date.slice(8) + ' 日';
      link.append(time, event.title);
      if (date === selectedDate) link.setAttribute('aria-current', 'date');
      link.onclick = () => {
        selectDate(date);
        byId('day-title').scrollIntoView({ block: 'nearest' });
      };
      list.append(link);
    }
  }
  byId('month-total').textContent = list.childElementCount;
  if (!list.childElementCount) list.textContent = '本月暂无纪念日。';
}
function renderMonth() {
  if (!accessKey || !selectedDate || byId('calendar').hidden) return;
  const month = selectedDate.slice(0, 7);
  const [year, n] = month.split('-').map(Number);
  if (!monthCache.has(month)) loadMonth(month);
  const info = monthCache.get(month);
  const occurrences = monthOccurrences(month);
  byId('month-year').value = year;
  byId('month-number').value = n;
  byId('prev-month').disabled = month === '1900-01';
  byId('next-month').disabled = month === '2100-12';
  byId('month-retry').hidden = !info.failed;
  const keepFocus = monthGrid.contains(document.activeElement);
  monthGrid.replaceChildren();
  const offset = (new Date(month + '-01').getUTCDay() + 6) % 7;
  for (let i = 0; i < offset; i++) monthGrid.append(document.createElement('span'));
  const last = monthEnd(year, n);
  for (let i = 1; i <= last; i++) {
    const date = month + '-' + pad(i), day = info.days?.[date];
    const events = occurrences.get(date) || [];
    const cell = document.createElement('button'), number = document.createElement('b');
    const label = document.createElement('small'), marker = document.createElement('em');
    cell.className = 'day-cell';
    cell.dataset.date = date;
    cell.classList.toggle('weekend', (offset + i - 1) % 7 >= 5);
    cell.classList.toggle('has-events', events.length > 0);
    cell.setAttribute('aria-pressed', String(date === selectedDate));
    cell.tabIndex = date === selectedDate ? 0 : -1;
    if (date === calendarToday) cell.setAttribute('aria-current', 'date');
    number.textContent = i;
    if (day) {
      const festival = day.festivals[0];
      label.textContent = festival || day.term || (day.lunar.endsWith('初一') ? day.lunar.slice(0, -2) : day.lunar.slice(-2));
      label.className = festival ? 'festival' : day.term ? 'term' : '';
      if (day.schedule) {
        const tag = document.createElement('span');
        tag.className = 'schedule' + (day.schedule === '班' ? ' work' : '');
        tag.textContent = day.schedule;
        cell.append(tag);
      }
    }
    if (events.length) marker.textContent = events.length > 1 ? events.length + ' 个纪念日' : events[0].title;
    cell.title = [date, weekText(date), day?.lunar, ...(day?.festivals || []), day?.term, day?.schedule, ...events.map(event => event.title)].filter(Boolean).join(' · ');
    cell.setAttribute('aria-label', cell.title);
    cell.append(number, label, marker);
    cell.onclick = () => selectDate(date);
    monthGrid.append(cell);
  }
  if (keepFocus) monthGrid.querySelector('[aria-pressed=true]').focus({ preventScroll: true });
  renderAgenda(info, occurrences);
}
function selectDate(date) {
  if (date < '1900-01-01' || date > '2100-12-31') return;
  selectedDate = date;
  renderMonth();
}
function moveMonth(shift) {
  const target = new Date(Date.UTC(Number(byId('month-year').value), Number(byId('month-number').value) - 1 + shift, 1));
  const last = monthEnd(target.getUTCFullYear(), target.getUTCMonth() + 1);
  selectDate(target.toISOString().slice(0, 8) + pad(Math.min(Number(selectedDate.slice(8)), last)));
}
byId('month-number').onchange = byId('month-year').onchange = () => moveMonth(0);
byId('prev-month').onclick = () => moveMonth(-1);
byId('next-month').onclick = () => moveMonth(1);
byId('month-today').onclick = () => selectDate(calendarToday);
byId('month-retry').onclick = () => { monthCache.delete(selectedDate.slice(0, 7)); renderMonth(); };
byId('date-add').onclick = () => { if (!saving && canEdit) openEditor(null, selectedDate); };
monthGrid.onkeydown = event => {
  const delta = { ArrowLeft:-1, ArrowRight:1, ArrowUp:-7, ArrowDown:7 }[event.key];
  if (!delta) return;
  event.preventDefault();
  selectDate(new Date(Date.parse(selectedDate) + delta * 86400000).toISOString().slice(0, 10));
};
function clearMonth() {
  selectedDate = calendarToday = '';
  calendarEvents = [];
  monthCache.clear();
  for (const id of ['month-grid','day-items','day-lunar','day-title','month-total','month-events']) byId(id).replaceChildren();
  byId('month-year').selectedIndex = byId('month-number').selectedIndex = -1;
}

function monthDay(date) {
  return Number(date.slice(5, 7)) + '月' + Number(date.slice(8)) + '日';
}
// A future yearly event starts on its original date, before its first anniversary.
function upcoming(event) {
  if (event.elapsedDays <= 0) return { date: event.date, days: -event.elapsedDays };
  if (!event.nextDate) return null;
  return { date: event.nextDate, days: event.daysUntil, years: event.nextAnniversary };
}
function renderBanner({today, events}) {
  const weekday = '日一二三四五六'[new Date(today + 'T00:00:00Z').getUTCDay()];
  byId('today').textContent = today.slice(0, 4) + '年' + monthDay(today) + ' · 星期' + weekday;
  byId('today').setAttribute('aria-label', '北京时间 ' + byId('today').textContent);
  let nearest;
  for (const event of events) {
    const next = upcoming(event);
    if (next && (!nearest || next.days < nearest.days)) nearest = { ...next, title: event.title };
  }
  const heading = byId('upcoming'), caption = byId('countdown');
  if (!nearest) {
    heading.textContent = '值得记住的日子';
    caption.textContent = events.length ? '已收藏 ' + events.length + ' 个日子' : '从一个特别的日子开始';
    return;
  }
  heading.textContent = nearest.title;
  const date = monthDay(nearest.date) + (nearest.years ? ' · ' + nearest.years + ' 周年' : '');
  if (!nearest.days) {
    caption.textContent = '就是今天 · ' + date;
    return;
  }
  const number = document.createElement('strong');
  number.textContent = nearest.days.toLocaleString('zh-CN');
  caption.replaceChildren('还有 ', number, ' 天 · ' + date);
}

function eventCard(event) {
  const card = byId('event-template').content.firstElementChild.cloneNode(true);
  card.dataset.search = (event.title + ' ' + event.date + ' ' + monthDay(event.date)).toLocaleLowerCase();
  const time = card.querySelector('time');
  time.dateTime = event.date;
  time.querySelector('span').textContent = Number(event.date.slice(5, 7)) + '月';
  time.querySelector('b').textContent = event.date.slice(8);
  card.querySelector('h3').textContent = event.title;
  card.querySelector('.event-date').textContent = event.date + (event.repeat === 'none' ? ' · 不重复' : ' · 每年重复');
  card.querySelector('.count span').textContent = event.elapsedDays < 0 ? '还有' : '已过';
  card.querySelector('.count strong').textContent = Math.abs(event.elapsedDays).toLocaleString('zh-CN');
  const next = upcoming(event);
  const hint = card.querySelector('.next-date');
  if (next) hint.title = next.date;
  if (!next) hint.textContent = '已结束';
  else if (!next.days) hint.textContent = next.years ? '今天是 ' + next.years + ' 周年' : '就是今天';
  else if (next.years) hint.textContent = '距 ' + next.years + ' 周年还有 ' + next.days + ' 天';
  else hint.textContent = '星期' + '日一二三四五六'[new Date(event.date).getUTCDay()];
  const edit = card.querySelector('.edit');
  edit.setAttribute('aria-label', '编辑 ' + event.title);
  edit.hidden = !canEdit;
  edit.onclick = () => openEditor(event);
  return card;
}
function filterEvents() {
  const query = byId('event-search').value.trim().toLocaleLowerCase();
  let matches = 0;
  for (const card of byId('events').children) {
    card.hidden = !card.dataset.search.includes(query);
    if (!card.hidden) matches++;
  }
  byId('search-empty').hidden = !query || matches > 0 || !byId('events').childElementCount;
}
byId('event-search').oninput = filterEvents;
byId('clear-search').onclick = () => {
  byId('event-search').value = '';
  filterEvents();
  byId('event-search').focus();
};
function renderState(data) {
  revision = data.revision;
  canEdit = data.editable;
  byId('add-event').disabled = !canEdit;
  byId('read-only').hidden = canEdit;
  calendarToday = data.today;
  if (!selectedDate) selectedDate = calendarToday;
  calendarEvents = data.events;
  renderMonth();
  renderBanner(data);
  byId('event-total').textContent = data.events.length;
  byId('events').replaceChildren(...data.events.map(eventCard));
  byId('empty').hidden = data.events.length > 0;
  filterEvents();
  const trash = data.trash || [];
  byId('trash-total').textContent = trash.length;
  byId('trash').replaceChildren();
  if (!trash.length) byId('trash').textContent = '回收站是空的。';
  for (const event of trash) {
    const row = document.createElement('div'), label = document.createElement('span'), restore = document.createElement('button');
    row.className = 'trash-row';
    label.textContent = event.title + ' · ' + event.date;
    restore.textContent = '恢复';
    restore.className = 'btn light';
    restore.disabled = !canEdit;
    restore.setAttribute('aria-label', '恢复 ' + event.title);
    restore.onclick = () => mutate({action: 'restore', id: event.id});
    row.append(label, restore);
    byId('trash').append(row);
  }
}

function openEditor(event, date = '') {
  if (saving || !canEdit) return;
  editingId = event?.id || null;
  byId('editor-title').textContent = event ? '编辑纪念日' : '添加纪念日';
  byId('event-title').value = event?.title || '';
  byId('event-date').value = event?.date || date;
  byId('event-repeat').value = event?.repeat || 'yearly';
  byId('remove-event').hidden = !event;
  byId('editor-status').textContent = '';
  editor.showModal();
}
function closeEditor() {
  editor.close();
  editingId = null;
  byId('event-title').value = byId('event-date').value = byId('editor-status').textContent = '';
  byId('event-repeat').value = 'yearly';
}
byId('add-event').onclick = () => openEditor();
byId('cancel-edit').onclick = () => { if (!saving) closeEditor(); };
editor.oncancel = e => { e.preventDefault(); if (!saving) closeEditor(); };
byId('save-event').onclick = () => {
  const title = byId('event-title').value.trim(), date = byId('event-date').value;
  if (!title || !date || !byId('event-date').checkValidity()) {
    byId('editor-status').textContent = '请填写名称和有效日期。';
    return;
  }
  mutate({action: 'save', id: editingId, title, date, repeat: byId('event-repeat').value});
};
byId('remove-event').onclick = () => mutate({action: 'remove', id: editingId});
function requestEvents(key, change) {
  const headers = { Authorization: 'Bearer ' + key };
  const options = { headers, signal: session.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' };
  if (change) {
    options.method = 'POST';
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify({ ...change, revision });
  }
  return fetch(apiRoot + '/events', options);
}
function setSaving(value) {
  saving = value;
  for (const control of editor.querySelectorAll('button,input,select')) control.disabled = value;
}
async function mutate(change) {
  if (saving || !canEdit) return;
  const {signal} = session;
  setSaving(true);
  byId('editor-status').textContent = '正在保存…';
  try {
    const response = await requestEvents(accessKey, change);
    if (signal.aborted) return;
    if (response.status === 409) {
      const latest = await requestEvents(accessKey);
      if (!latest.ok) throw new Error('数据已变动，请重新解锁后核对。');
      const data = await latest.json();
      if (signal.aborted) return;
      closeEditor();
      renderState(data);
      throw new Error('其他页面已修改数据，已刷新列表，请核对后重试。');
    }
    if (!response.ok) throw new Error(response.status === 400 ? '请检查名称和日期，含回收站最多保存 200 条。' : response.status === 401 ? '密钥已失效，请重新解锁。' : '保存失败，请稍后重试。');
    const data = await response.json();
    if (signal.aborted) return;
    closeEditor();
    if (change.action === 'save' && !byId('calendar').hidden &&
        (change.repeat === 'none' || change.date > selectedDate || change.date.slice(5) !== selectedDate.slice(5))) {
      selectedDate = change.date;
    }
    if (change.action !== 'remove') byId('event-search').value = '';
    renderState(data);
    notify({save:'纪念日已保存', remove:'已移入回收站，可在列表下方恢复', restore:'纪念日已恢复'}[change.action]);
  } catch (error) {
    if (signal.aborted) return;
    const text = error instanceof TypeError ? '网络连接失败，请重试。' : error.message;
    if (editor.open) byId('editor-status').textContent = text;
    else notify(text);
  } finally {
    if (!signal.aborted) setSaving(false);
  }
}

function updateSubscription() {
  const sources = Array.from(document.querySelectorAll('.source:checked'), input => input.value);
  const include = byId('anniversaries').checked;
  const year = byId('years').value.trim();
  const [first, last = first] = year.split('-').map(Number);
  let error = '';
  if (!sources.length && !include) error = '请至少选择一种日历。';
  else if (year && (!/^\d{4}(-\d{4})?$/.test(year) || first < 1900 || last > 2100 || last < first || last - first > 10)) {
    error = '年份须在 1900–2100 年内，最多连续 11 年。';
  }
  byId('subscription-status').textContent = error;
  byId('copy').disabled = Boolean(error);
  if (visitorMode) {
    byId('check-feed').disabled = Boolean(error);
    byId('feed-result').textContent = '';
  }
  byId('subscription').value = '';
  if (error || !accessKey) return;
  const link = new URL(apiRoot + '/calendar.ics', location.origin);
  if (visitorMode) link.searchParams.set('feed', visitorFeedId);
  else link.searchParams.set('token', accessKey);
  link.searchParams.set('sources', sources.join(','));
  link.searchParams.set('anniversaries', String(include));
  link.searchParams.set('icons', document.querySelector('input[name=icons]:checked').value);
  if (year) link.searchParams.set('year', year);
  byId('subscription').value = link.href;
}
byId('subscribe').oninput = updateSubscription;
if (visitorMode) byId('check-feed').onclick = async () => {
  const link = byId('subscription').value;
  if (!link) return;
  const result = byId('feed-result');
  const button = byId('check-feed');
  button.disabled = true;
  result.textContent = '正在检查…';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(link, { signal: controller.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' });
    if (link !== byId('subscription').value) return;
    if (!response.ok) { result.textContent = '订阅服务返回 HTTP ' + response.status + '，请稍后重试。'; return; }
    const text = await response.text();
    if (link !== byId('subscription').value) return;
    if (!/^text\/calendar\b/i.test(response.headers.get('Content-Type') || '') ||
        !text.startsWith('BEGIN:VCALENDAR\r\n') || !text.trimEnd().endsWith('END:VCALENDAR')) {
      result.textContent = '没有收到有效的日历文件，请稍后重试。'; return;
    }
    const total = (text.match(/^BEGIN:VEVENT\r?$/gm) || []).length;
    result.textContent = total ? '检查通过：已读取 ' + total + ' 条日历事件。' : '链接可访问，但目前没有事件。请添加纪念日或选择其他内容。';
  } catch {
    if (link === byId('subscription').value) result.textContent = '连接未成功，请换个网络再检查。';
  } finally {
    clearTimeout(timeout);
    if (link === byId('subscription').value) button.disabled = false;
  }
};
byId('copy').onclick = async () => {
  const {signal} = session;
  try {
    await navigator.clipboard.writeText(byId('subscription').value);
    if (!signal.aborted) notify('订阅链接已复制');
  } catch {
    if (!signal.aborted) notify('请点眼睛图标显示链接，再手动复制。');
  }
};
byId('subscription').onclick = () => { if (byId('subscription').type === 'text') byId('subscription').select(); };

function lock() {
  session.abort();
  session = new AbortController();
  accessKey = visitorFeedId = '';
  revision = 0;
  canEdit = false;
  clearMonth();
  setSaving(false);
  closeEditor();
  clearTimeout(toastTimer);
  byId('protected').hidden = byId('app-nav').hidden = byId('lock').hidden = true;
  byId('login').hidden = byId('private-note').hidden = visitorMode;
  byId('visitor-start').hidden = !visitorMode;
  byId('recycle').open = false;
  byId('today').removeAttribute('aria-label');
  byId('event-total').textContent = byId('trash-total').textContent = '0';
  for (const id of ['events','trash','upcoming','today','countdown','message','login-status','subscription-status']) byId(id).replaceChildren();
  for (const id of ['key','event-search','subscription','years']) byId(id).value = '';
  for (const input of byId('subscribe').querySelectorAll('input[type=checkbox],input[type=radio]')) input.checked = input.defaultChecked;
  setVisible(byId('key'), byId('toggle-key'), false);
  showPage('memories');
  byId('unlock').disabled = false;
  if (!visitorMode) byId('key').focus({preventScroll:true});
}
byId('lock').onclick = lock;
window.addEventListener('pagehide', lock);
byId('unlock').onclick = async () => {
  if (visitorMode) return;
  const key = byId('key').value, {signal} = session;
  const status = byId('login-status');
  if (!key) {
    status.textContent = '请先输入访问密钥。';
    byId('key').focus();
    return;
  }
  byId('unlock').disabled = true;
  status.textContent = '正在验证…';
  try {
    const response = await requestEvents(key);
    if (!response.ok) throw new Error(response.status === 401 ? '访问密钥不正确，请重新输入。' : response.status === 503 ? '日历尚未配置完成。' : '暂时无法读取，请稍后重试。');
    const data = await response.json();
    if (signal.aborted) return;
    renderState(data);
    accessKey = key;
    updateSubscription();
    byId('key').value = status.textContent = '';
    setVisible(byId('key'), byId('toggle-key'), false);
    byId('login').hidden = byId('private-note').hidden = true;
    byId('app-nav').hidden = byId('lock').hidden = byId('protected').hidden = false;
    showPage('memories');
  } catch (error) {
    if (!signal.aborted) status.textContent = error instanceof TypeError ? '暂时无法读取，请检查网络或访问密钥。' : error.message;
  } finally {
    if (!signal.aborted) byId('unlock').disabled = false;
  }
};
byId('key').onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) byId('unlock').click(); };
// This edition has no shared guest account. Each browser profile opens its own
// calendar. Keep the edit key off the URL and out of subscription links.
async function openVisitorCalendar() {
  const {signal} = session;
  const status = byId('visitor-status');
  byId('visitor-retry').hidden = true;
  status.textContent = '正在打开日历…';
  try {
    const storageName = 'calendar.visitor.v1';
    let key = localStorage.getItem(storageName);
    if (!key) {
      const random = crypto.getRandomValues(new Uint8Array(32));
      key = Array.from(random, n => n.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(storageName, key);
    }
    if (!/^[a-f0-9]{64}$/.test(key) || localStorage.getItem(storageName) !== key) throw new Error('storage');
    const response = await requestEvents(key);
    const feed = response.headers.get('X-Calendar-Feed');
    if (!response.ok || !/^[a-f0-9]{64}$/.test(feed || '')) throw new Error('network');
    const data = await response.json();
    if (signal.aborted) return;
    accessKey = key;
    visitorFeedId = feed;
    renderState(data);
    updateSubscription();
    byId('visitor-start').hidden = true;
    byId('protected').hidden = byId('app-nav').hidden = false;
    showPage('memories');
  } catch (error) {
    if (signal.aborted) return;
    status.textContent = error.name === 'SecurityError' || error.name === 'QuotaExceededError' || error.message === 'storage'
      ? '请允许浏览器保存网站数据，才能再次打开自己的日历。' : '暂时无法打开日历，请稍后重试。';
    byId('visitor-retry').hidden = false;
  }
}
if (visitorMode) {
  byId('visitor-retry').onclick = openVisitorCalendar;
  window.addEventListener('pageshow', event => { if (event.persisted) openVisitorCalendar(); });
  window.addEventListener('storage', event => {
    if (event.key === 'calendar.visitor.v1' || event.key === null) location.reload();
  });
  openVisitorCalendar();
}
</script>
</body>
</html>`;
}

// Only public date metadata is calculated here. No D1 access or external requests.
async function monthMetadata(month) {
  const [year, number] = month.split('-').map(Number);
  const { default: { Solar, HolidayUtil } } = await import('lunar-javascript');
  const { FIXED_FESTIVALS, getDynamicFestivals } = await getFestivals();
  const dynamic = getDynamicFestivals(year);
  const days = {};
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  for (let day = 1; day <= length; day++) {
    const date = month + '-' + String(day).padStart(2, '0');
    const lunar = Solar.fromYmd(year, number, day).getLunar();
    const holiday = HolidayUtil.getHoliday(date);
    const festivals = [FIXED_FESTIVALS[date.slice(5)]?.name, ...lunar.getFestivals()];
    for (const event of dynamic) if (event.date === date) festivals.push(event.name);
    days[date] = {
      lunar: lunar.getMonthInChinese() + '月' + lunar.getDayInChinese(),
      festivals: [...new Set(festivals.filter(Boolean))],
      term: lunar.getJieQi() || '',
      schedule: holiday ? (holiday.isWork() ? '班' : '休') : '',
      holiday: holiday?.getName() || '',
    };
  }
  return days;
}

async function calendarMonthResponse(url, head) {
  const month = url.searchParams.get('month') || '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < '1900-01' || month > '2100-12') return privateResponse('Invalid month', 400);
  return privateResponse(head ? null : JSON.stringify(await monthMetadata(month)), 200, 'application/json; charset=utf-8');
}

async function subscriptionResponse(request, url, events, generatePublic, publicEvents) {
  const allowed = ['holidays', 'lunar', 'solar', 'festivals', 'yiji'];
  const requested = url.searchParams.get('sources') || '';
  const sources = [...new Set(requested.split(',').filter(Boolean))];
  if (sources.some(source => !allowed.includes(source))) return privateResponse('Invalid sources', 400);
  const includeAnniversaries = url.searchParams.get('anniversaries') !== 'false';
  if (!sources.length && !includeAnniversaries) return privateResponse('Select at least one calendar', 400);
  const icons = url.searchParams.get('icons') === 'true';
  const year = url.searchParams.get('year');
  const currentYear = Number(privateToday().slice(0, 4));
  const range = year || currentYear + '-' + (currentYear + 2);
  const match = /^(\d{4})(?:-(\d{4}))?$/.exec(range);
  const first = match && Number(match[1]), last = match && Number(match[2] || match[1]);
  if (!match || first < 1900 || last > 2100 || last < first || last - first > 10) return privateResponse('Invalid year range (maximum 11 years)', 400);
  // Calendar clients often probe with HEAD. Validate the selection first, but
  // never fetch the visitor's data or run the lunar generator for that probe.
  const mime = 'text/calendar; charset=utf-8';
  if (request.method === 'HEAD') return privateResponse(null, 200, mime);
  let ics = privateICS(includeAnniversaries ? events : [], icons);
  const chunks = [];
  let covered = Boolean(publicEvents);
  for (let y = first; covered && y <= last; y++) {
    for (const source of sources) {
      const text = publicEvents[source]?.[y]?.[Number(icons)];
      if (typeof text !== 'string') { covered = false; break; }
      chunks.push(text);
    }
  }
  if (sources.length && covered) {
    // Only static public blocks are shared. The visitor component is always fresh.
    ics = ics.replace('X-WR-CALNAME:我的纪念日', 'X-WR-CALNAME:我的定制日历')
      .replace(/END:VCALENDAR\r\n$/, () => chunks.join('') + 'END:VCALENDAR\r\n');
  } else if (sources.length) {
    if (typeof generatePublic !== 'function') return privateResponse('Calendar generator unavailable', 503);
    const publicICS = await generatePublic({ sources, holidayApi: null, year: range, icons });
    if (!publicICS.startsWith('BEGIN:VCALENDAR') || !publicICS.includes('END:VCALENDAR')) throw new Error('Invalid calendar');
    const personalEvents = ics.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT\r\n/g) || [];
    ics = publicICS.replace(/X-WR-CALNAME:[^\r\n]*/, 'X-WR-CALNAME:我的定制日历')
      .replace(/END:VCALENDAR\s*$/, personalEvents.join('') + 'END:VCALENDAR\r\n');
  }
  return privateResponse(ics, 200, mime);
}

async function handlePrivateCalendar(request, env, generatePublic) {
  const url = new URL(request.url);
  const write = request.method === 'POST' && url.pathname === '/private/events';
  if (request.method !== 'GET' && request.method !== 'HEAD' && !write) return privateResponse('Method not allowed', 405);
  const page = url.pathname === '/private' || url.pathname === '/private/';
  if (page) return privateResponse(request.method === 'HEAD' ? null : privateCalendarHTML(), 200, 'text/html; charset=utf-8');
  if (!['/private/events', '/private/calendar.ics', '/private/month'].includes(url.pathname)) return privateResponse('Not found', 404);
  if (!env.CALENDAR_TOKEN || env.CALENDAR_TOKEN.length < 32 || (!env.ANNIVERSARIES_JSON && !env.CALENDAR_DB)) return privateResponse('Private calendar not configured', 503);
  const bearer = request.headers.get('Authorization');
  const supplied = bearer?.startsWith('Bearer ') ? bearer.slice(7) : url.searchParams.get('token');
  if (!await privateTokenMatches(supplied, env.CALENDAR_TOKEN)) return privateResponse('Unauthorized', 401);
  if (write && (!bearer?.startsWith('Bearer ') || request.headers.get('Origin') !== url.origin)) return privateResponse('Forbidden', 403);
  try {
    if (url.pathname === '/private/month') return await calendarMonthResponse(url, request.method === 'HEAD');
    const state = await loadPrivateState(env);
    if (write) return updateCalendarState(request, state, async (events, revision) => {
      const result = await env.CALENDAR_DB.prepare('UPDATE private_calendar SET events = ?, revision = revision + 1 WHERE id = 1 AND revision = ?')
        .bind(JSON.stringify(events), revision).run();
      return result.meta.changes === 1;
    });
    const events = state.events;
    if (url.pathname === '/private/calendar.ics') return await subscriptionResponse(request, url, events, generatePublic);
    return privateStateResponse(state, request.method === 'HEAD');
  } catch {
    return privateResponse('Private calendar configuration error', 503);
  }
}

// The public deployment has its own SQLite-backed namespace. The browser keeps
// the edit key, while only a one-way derived identifier goes into the ICS URL.
async function visitorFeed(key) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('calendar-feed:' + key));
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

export class VisitorCalendar {
  constructor(ctx) { this.storage = ctx.storage; }

  async fetch(request) {
    const storage = this.storage;
    const state = await storage.get('calendar') || { events: [], revision: 0 };
    // Only the Worker can call this object's internal feed route. Public feed
    // requests receive the rendered ICS, never the editable state or trash JSON.
    if (new URL(request.url).pathname === '/feed') return Response.json(state.events);
    const current = { ...state, editable: true };
    if (request.method === 'GET') return privateStateResponse(current);
    return updateCalendarState(request, current, async (events, revision) => {
      // A compare-and-set inside the storage transaction protects concurrent tabs.
      return storage.transaction(async txn => {
        const latest = await txn.get('calendar');
        if ((latest?.revision ?? 0) !== revision) return false;
        await txn.put('calendar', { events, revision: revision + 1 });
        return true;
      });
    });
  }
}

export async function handleVisitorCalendar(request, env, publicEvents) {
  // Fail closed if the two deployments are ever accidentally mixed.
  if (env.CALENDAR_MODE !== 'public' || !env.VISITOR_CALENDARS || env.CALENDAR_DB || env.CALENDAR_TOKEN || env.ANNIVERSARIES_JSON) {
    return privateResponse('Invalid calendar deployment', 503);
  }
  const url = new URL(request.url);
  const path = url.pathname;
  const write = request.method === 'POST' && path === '/events';
  if (!write && !['GET', 'HEAD'].includes(request.method)) return privateResponse('Method not allowed', 405);
  const head = request.method === 'HEAD';
  const objects = env.VISITOR_CALENDARS;
  const calendar = feed => objects.get(objects.idFromName(feed));
  try {
    if (path === '/') return privateResponse(head ? null : privateCalendarHTML(true), 200, 'text/html; charset=utf-8');
    if (path === '/month') return await calendarMonthResponse(url, head);
    if (path === '/events') {
      if (write && request.headers.get('Origin') !== url.origin) return privateResponse('Forbidden', 403);
      const key = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('Authorization') || '')?.[1];
      if (!key) return privateResponse('Missing browser key', 401);
      if (head) return privateResponse(null, 200, 'application/json; charset=utf-8');
      if (write && Number(request.headers.get('Content-Length')) > 8192) return privateResponse('Request too large', 413);
      const feed = await visitorFeed(key);
      // Never forward the edit key to storage or any public calendar generator.
      const options = write ? { method:'POST', body:request.body, headers:{'Content-Type':request.headers.get('Content-Type') || ''} } : {};
      const result = await calendar(feed).fetch('https://calendar.internal/events', options);
      const response = new Response(result.body, result);
      if (result.ok) response.headers.set('X-Calendar-Feed', feed);
      return response;
    }
    if (path === '/calendar.ics') {
      const feed = url.searchParams.get('feed');
      if (!/^[a-f0-9]{64}$/.test(feed || '')) return privateResponse('Missing feed', 404);
      const events = head || url.searchParams.get('anniversaries') === 'false' ? [] :
        await (await calendar(feed).fetch('https://calendar.internal/feed')).json();
      return await subscriptionResponse(request, url, events, generateCalendar, publicEvents);
    }
    return privateResponse('Not found', 404);
  } catch {
    return privateResponse('Calendar unavailable', 503);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (env.CALENDAR_MODE === 'public') return handleVisitorCalendar(request, env);
    if (env.VISITOR_CALENDARS) return privateResponse('Invalid calendar deployment', 503);
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/private" || path.startsWith("/private/")) {
      return handlePrivateCalendar(request, env, generateCalendar);
    }

    // 根路径返回网页界面
    if (path === '/' || path === '') {
      const html = renderHTML(url.origin);
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    // CORS 头部
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 200,
        headers: corsHeaders,
      });
    }

    // 预览端点
    if (path === '/api/preview') {
      return handlePreviewRequest(url.searchParams, corsHeaders);
    }

    const { searchParams } = url;

    try {
      const sources = searchParams.get('sources');
      const holidayApi = searchParams.get('holidayApi');
      const year = searchParams.get('year');
      const iconsStr = searchParams.get('icons');

      // icons 参数：默认 true；显式传 false 才关闭
      const icons = iconsStr !== 'false';

      const sourceList = sources
        ? sources.split(',').map(s => s.trim().toLowerCase())
        : ['holidays', 'lunar', 'solar', 'festivals'];

      const validSources = ['holidays', 'lunar', 'solar', 'yiji', 'festivals'];
      const filtered = sourceList.filter(s => validSources.includes(s));

      if (filtered.length === 0) {
        return new Response(JSON.stringify({ error: '至少需要一个有效的 sources 参数' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      console.log(`[API] 请求：sources=${filtered.join(',')} year=${year || 'default'} icons=${icons}`);

      // 判断是否为标准请求（无自定义 year/holidayApi），走静态文件代理
      const sourcesKey = filtered.join(',');
      const isStandardRequest = !year && !holidayApi;

      let icsContent = null;

      if (isStandardRequest) {
        icsContent = await fetchStaticICS(sourcesKey, icons);
        // 标准请求：静态代理失败，返回 503（不回退动态生成，避免返回不完整 ICS）
        if (!icsContent) {
          console.log('[API] 静态代理失败，返回 503');
          return new Response('Temporary unavailable. Please try again later.', {
            status: 503,
            headers: corsHeaders,
          });
        }
      } else {
        // 非标准请求（自定义参数），走动态生成
        icsContent = await generateCalendar({
          sources: filtered,
          holidayApi: holidayApi || null,
          year: year || null,
          icons,
        });
      }

      const filename = `calendar-${filtered.join('-')}.ics`;
      const headers = {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 's-maxage=3600, stale-while-revalidate=86400',
        ...corsHeaders,
      };

      return new Response(icsContent, {
        status: 200,
        headers,
      });

    } catch (error) {
      console.error('[API] 错误：', error);
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }
  },
};
