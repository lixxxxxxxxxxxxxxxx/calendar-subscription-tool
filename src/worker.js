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

async function updatePrivateState(request, env, state) {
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
  const result = await env.CALENDAR_DB.prepare('UPDATE private_calendar SET events = ?, revision = revision + 1 WHERE id = 1 AND revision = ?')
    .bind(JSON.stringify(events), state.revision).run();
  if (result.meta.changes !== 1) return privateResponse('Calendar changed; reload before saving', 409);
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

function privateICS(events, icons = false, options = {}) {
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
  if (options.daily !== false) {
    // Separate dated events keep each day's elapsed count correct even between syncs.
    const dayMs = 86400000;
    const todayMs = Date.parse((options.today || privateToday()) + 'T00:00:00Z');
    const windowStart = todayMs - 31 * dayMs, windowEnd = todayMs + 93 * dayMs;
    for (const event of events) {
      if (!(event.dailyCount ?? event.repeat !== 'none')) continue;
      const startMs = Date.parse(event.date + 'T00:00:00Z');
      const title = icons ? '❤️ ' + event.title : event.title.replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]/gu, '').trim();
      for (let time = Math.max(startMs, windowStart); time <= windowEnd; time += dayMs) {
        const date = new Date(time).toISOString().slice(0, 10);
        const end = new Date(time + dayMs).toISOString().slice(0, 10);
        const elapsed = Math.round((time - startMs) / dayMs);
        lines.push('BEGIN:VEVENT', 'UID:' + event.id + '-elapsed-' + date.replace(/-/g, '') + '@private-anniversary',
          'DTSTAMP:' + (event.updated || '20260101T000000Z'), 'LAST-MODIFIED:' + (event.updated || '20260101T000000Z'),
          'SEQUENCE:' + (event.sequence || 0), 'DTSTART;VALUE=DATE:' + date.replace(/-/g, ''),
          'DTEND;VALUE=DATE:' + end.replace(/-/g, ''), ...(event.deleted ? ['STATUS:CANCELLED'] : []),
          'SUMMARY:' + escape((title || '纪念日') + '距离今天已经' + elapsed + '天了'),
          'DESCRIPTION:' + escape('纪念起始日：' + event.date + '。截至本条目日期 ' + date + '，已经过去 ' + elapsed + ' 天。起始日计为 0 天，跨年及周年不归零。'),
          'CLASS:PRIVATE', 'TRANSP:TRANSPARENT', 'END:VEVENT');
      }
    }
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

function privateCalendarHTML() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f6f5f2"><title>日子 · 我的私密纪念日</title><style>
:root{color-scheme:light;--bg:#f6f5f2;--surface:#fff;--ink:#292a2e;--muted:#6f7078;--line:#e7e5e1;--accent:#77566f;--accent-dark:#5d3d55;--soft:#f3edf2;--green:#426857;--radius:22px}*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:100px}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased}button,input,select,textarea{font:inherit}button,a,input,select,textarea,summary{-webkit-tap-highlight-color:transparent}a{color:inherit;text-decoration:none}button{cursor:pointer}button:disabled{cursor:wait;opacity:.55}button,a,input,select,textarea,summary{outline-offset:4px}button:focus-visible,a:focus-visible,summary:focus-visible{outline:3px solid #b89caf}input:focus,select:focus,textarea:focus{outline:3px solid #e5d9e2;border-color:var(--accent)}h1,h2,h3,p{margin:0}h1,h2,h3{line-height:1.35;letter-spacing:-.035em}h2{font-size:20px}p{color:var(--muted)}[hidden]{display:none!important}.wrap{width:min(1280px,calc(100% - 80px));margin:auto}.topbar{border-bottom:1px solid var(--line);background:rgba(246,245,242,.96)}.topbar-inner{min-height:88px;display:flex;align-items:center;justify-content:space-between;gap:24px}.brand{display:flex;gap:12px;align-items:center}.brand-mark{display:grid;place-items:center;width:42px;height:46px;border-radius:12px;background:var(--accent);color:white;font-family:serif;font-size:24px;box-shadow:inset 0 0 0 1px #ffffff30}.brand strong{font-size:22px;letter-spacing:.12em}.brand small{display:block;font-size:11px;letter-spacing:.16em;color:var(--muted)}.private-badge{color:var(--green);font-size:12px;display:flex;align-items:center;gap:6px}.private-badge:before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}.header-actions{display:flex;align-items:center;gap:30px}.header-nav{display:flex;gap:8px}.header-nav a{padding:10px 14px;border-radius:10px;color:var(--muted)}.header-nav a:hover{color:var(--accent);background:var(--soft)}.btn{min-height:46px;border-radius:12px;padding:10px 18px;border:1px solid transparent;background:var(--accent);color:white;font-weight:600;display:inline-flex;justify-content:center;align-items:center;gap:8px;transition:background .15s,transform .15s}.btn:hover{background:var(--accent-dark)}.btn:active{transform:translateY(1px)}.secondary{background:white;color:var(--ink);border:1px solid var(--line)}.secondary:hover{background:var(--soft);border-color:#d5c7d1}.ghost{color:var(--muted);background:transparent;border-color:transparent}.ghost:hover{background:var(--soft);color:var(--accent)}.full{width:100%}.eyebrow{text-transform:uppercase;font-size:11px;font-weight:600;letter-spacing:.18em;color:var(--accent);margin-bottom:14px}.login-layout{margin:0 auto;display:grid;grid-template-columns:1.15fr 1fr;align-items:center;gap:100px;max-width:1080px;min-height:calc(100svh - 160px);padding:64px 0}.login-story h1{font-family:"Songti SC","Noto Serif CJK SC",Georgia,serif;font-weight:500;font-size:clamp(36px,4vw,52px);line-height:1.4;letter-spacing:.01em}.login-story>p:not(.eyebrow){font-size:16px;max-width:340px;margin:20px 0 32px;line-height:1.9}.story-art{width:240px;height:152px;position:relative;margin:8px 0 30px}.paper{position:absolute;left:35px;top:4px;width:165px;height:134px;border:1px solid #d3c5cb;border-radius:13px;background:#eee4e9;transform:rotate(-10deg)}.paper.front{left:57px;top:8px;background:#fffdf9;transform:rotate(6deg);box-shadow:0 12px 30px #54394c0c;text-align:center;overflow:hidden}.paper.front:before{content:'每一天';display:block;border-bottom:1px solid var(--line);font-size:11px;letter-spacing:4px;padding:10px;color:var(--muted)}.paper-heart{font-family:Georgia,serif;color:var(--accent);font-size:54px;line-height:1.25}.story-note{font-size:12px;letter-spacing:.06em;color:var(--muted)}.login-card{background:var(--surface);border:1px solid var(--line);border-radius:28px;padding:38px;box-shadow:0 18px 60px #30262b06}.login-card h2{font-size:25px;margin-bottom:9px}.login-card>p{margin-bottom:30px}.field{margin-top:18px}.field>label,fieldset>legend{display:block;font-size:13px;font-weight:600;margin-bottom:8px}.field input,.field select,.field textarea,.search{display:block;width:100%;min-width:0;border:1px solid #dcdad7;border-radius:11px;background:#fff;padding:12px 13px;color:var(--ink);min-height:46px;transition:border-color .15s}input::placeholder,textarea::placeholder{color:#94929a;font-size:13px}input[type=date]{min-height:48px;width:100%;max-width:100%;appearance:none;-webkit-appearance:none}input[type=date]::-webkit-date-and-time-value{text-align:left}.login-card .btn{margin-top:22px}.login-note{font-size:12px;text-align:center;margin-top:22px!important;margin-bottom:0!important}.login-layout+footer{margin-top:0}.page-hero{display:flex;justify-content:space-between;align-items:center;gap:30px;padding:46px 0 34px}.page-hero h1{font-size:32px;font-weight:600;margin-bottom:10px}.page-hero .eyebrow{margin-bottom:8px}.date-pill{font-size:12px;background:#ecebe7;border-radius:50px;padding:8px 13px;white-space:nowrap;align-self:flex-start}.dashboard{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:28px;align-items:start}.list-heading{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:20px}.list-heading h2{display:flex;align-items:center;gap:9px;white-space:nowrap}.number-badge{background:#eae5e8;color:var(--accent);padding:1px 8px;border-radius:7px;font-size:12px;font-weight:500}.search{max-width:210px;background:transparent;min-height:42px;padding:9px 12px;font-size:13px}.events-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.event-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:25px;min-width:0;display:flex;flex-direction:column;position:relative;overflow:hidden}.event-card:nth-child(4n+1){background:#fbf6f8;border-color:#e9dfe6}.event-card:nth-child(4n+2){background:#f2f7f3;border-color:#dde7df}.event-card:nth-child(4n+3){background:#faf6ee;border-color:#e8e1d6}.event-card:before{content:'';height:3px;width:36px;background:#b99aaf;border-radius:10px;margin-bottom:20px}.event-card:nth-child(4n+2):before{background:#9fb7a6}.event-card:nth-child(4n+3):before{background:#c8b58a}.card-top{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}.event-card h3{font-size:18px;font-weight:600;overflow-wrap:anywhere;flex:1}.repeat-label{font-size:10px;padding:3px 7px;border-radius:6px;background:#ffffffa8;border:1px solid #00000008;white-space:nowrap;color:var(--muted)}.event-date{font-size:12px;margin-top:7px}.count{display:flex;align-items:baseline;gap:7px;margin:21px 0 2px;color:var(--accent);font-variant-numeric:tabular-nums;flex-wrap:wrap}.count strong{font-size:clamp(38px,3.6vw,54px);font-weight:500;line-height:1.15;letter-spacing:-.05em}.count span{font-size:13px}.event-card:nth-child(4n+2) .count{color:#456a56}.elapsed-caption{font-size:12px;overflow-wrap:anywhere;line-height:1.75;min-height:22px}.next-date{border-top:1px solid #292a2e12;margin-top:19px;padding-top:14px;font-size:12px;line-height:1.9}.daily-label{font-size:11px;color:var(--green);margin-top:5px}.daily-label.off{color:var(--muted)}.card-actions{display:flex;gap:8px;margin-top:auto;padding-top:18px}.card-actions button{font-size:12px;min-height:40px;padding:7px 12px;background:#ffffffb3;border:1px solid #292a2e0c;border-radius:9px;color:#4e4a50}.card-actions button:hover{background:white;border-color:#c5b2c0}.card-actions .remove{margin-left:auto;background:transparent;border-color:transparent;color:#7b7379}.card-actions .remove:hover{color:#9c4554;background:#f4e8e9}.panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:26px;min-width:0}.panel-subtitle{font-size:12px;margin-top:6px}.editor-panel{position:sticky;top:24px}.editor-panel h2{font-size:19px}.two-fields{display:grid;grid-template-columns:1fr 1fr;gap:12px}.editor-panel .two-fields{grid-template-columns:1fr}.editor-panel .field{margin-top:18px}.switch-row{display:flex;align-items:center;gap:10px;cursor:pointer;font-size:13px}.switch-row input{appearance:none;-webkit-appearance:none;width:34px;height:20px;flex:0 0 34px;border-radius:14px;background:#d4d3d6;position:relative;cursor:pointer;margin:0;transition:background .15s}.switch-row input:before{content:'';position:absolute;width:14px;height:14px;left:3px;top:3px;background:white;border-radius:50%;transition:transform .15s;box-shadow:0 1px 3px #0002}.switch-row input:checked{background:var(--accent)}.switch-row input:checked:before{transform:translateX(14px)}.switch-row input:focus-visible{outline:3px solid #b89caf;outline-offset:3px}.daily-setting{padding:16px 0 20px;margin-top:6px}.hint{font-size:11px;line-height:1.8;margin-top:8px;color:var(--muted)}.editor-actions{display:flex;flex-direction:column;gap:8px}.editor-foot{font-size:11px;text-align:center;margin-top:13px}.editor-status{color:var(--accent);font-size:12px;margin-top:10px;overflow-wrap:anywhere}.editor-status:empty{display:none}.empty-state{grid-column:1/-1;text-align:center;padding:42px 20px;border:1px dashed #cec6cb;border-radius:20px;font-size:13px}.empty-state strong{display:block;font-size:18px;margin-bottom:9px;color:var(--ink)}.trash-panel{margin-top:20px;border-top:1px solid var(--line);padding-top:14px}.trash-panel summary{cursor:pointer;min-height:44px;display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;list-style:none}.trash-panel summary::-webkit-details-marker{display:none}.trash-panel summary:before{content:'›';font-size:18px;transition:transform .15s}.trash-panel[open] summary:before{transform:rotate(90deg)}.trash-panel #trash{font-size:12px;color:var(--muted)}.trash-row{display:flex;gap:12px;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--line)}.trash-row p{overflow-wrap:anywhere;min-width:0}.trash-row button{flex-shrink:0;min-height:40px;font-size:12px}.subscription-section{margin-top:44px}.section-heading{display:flex;align-items:baseline;gap:16px;margin-bottom:20px}.section-heading p{font-size:12px}.subscription-grid{display:grid;grid-template-columns:1.2fr 1fr;gap:24px}.subscription-grid h3{font-size:16px;margin-bottom:20px}.choices{display:grid;grid-template-columns:1fr 1fr;gap:10px}.choice{display:flex;align-items:center;gap:10px;cursor:pointer;border:1px solid var(--line);border-radius:11px;padding:12px;font-size:12px;min-height:48px;background:#fcfcfb}.choice:has(input:checked){border-color:#cdb9c7;background:#f7f1f5;color:var(--accent-dark)}.choice input{width:16px;height:16px;flex:0 0 16px;margin:0;accent-color:var(--accent);cursor:pointer}.subscription-settings{display:grid;grid-template-columns:1.2fr 1fr;gap:16px;align-items:end;margin-top:6px}fieldset{border:0;padding:0;margin:0;min-width:0}.segmented{display:flex;padding:4px;background:#f0eeef;border-radius:10px;min-height:46px;gap:3px}.segmented label{flex:1;text-align:center;position:relative;cursor:pointer;font-size:12px}.segmented label span{display:block;padding:8px 6px;border-radius:7px;white-space:nowrap}.segmented input{position:absolute;opacity:0;width:100%;height:100%;left:0;top:0;margin:0;cursor:pointer}.segmented input:checked+span{background:white;color:var(--accent-dark);box-shadow:0 1px 5px #00000009}.segmented input:focus-visible+span{outline:2px solid var(--accent)}#generate{margin-top:20px;min-height:43px;font-size:12px}.steps{display:flex;gap:12px;align-items:flex-start;margin-bottom:18px}.step-number{width:24px;height:24px;flex:0 0 24px;background:var(--soft);color:var(--accent);display:grid;place-items:center;border-radius:50%;font-size:11px}.steps strong{font-size:13px;font-weight:500;display:block}.steps p{font-size:12px;margin-top:3px}.link-box{margin-top:21px;padding:16px;background:#f6f5f3;border:1px solid var(--line);border-radius:14px}.link-box label{font-size:11px;color:var(--muted)}#subscription{width:100%;resize:vertical;min-height:82px;max-height:180px;border:0;background:transparent;font-size:11px;line-height:1.7;padding:10px 0;margin:0;word-break:break-all;color:#6c626b}#copy{margin-top:4px;font-size:13px}.safety-note{font-size:11px;color:var(--muted);margin-top:13px;line-height:1.8}.details-help{margin-top:16px;color:var(--muted);font-size:11px}.details-help summary{cursor:pointer;min-height:32px}.details-help p{line-height:1.9;margin-top:8px}.footer{display:flex;justify-content:space-between;gap:16px;border-top:1px solid var(--line);padding:22px 0;margin-top:45px;color:#7d787d;font-size:11px;letter-spacing:.04em}#message{position:fixed;left:50%;bottom:max(24px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:10;max-width:min(480px,calc(100vw - 32px));padding:13px 20px;background:#343038;color:#fff;border-radius:12px;box-shadow:0 8px 32px #30263022;font-size:13px;text-align:center;overflow-wrap:anywhere}#message:empty{display:none}.mobile-add{display:none}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media(min-width:1500px){.dashboard{grid-template-columns:minmax(0,1fr) 370px}.editor-panel .two-fields{grid-template-columns:1fr 1fr}}
@media(max-width:1100px){.wrap{width:calc(100% - 48px)}.dashboard{grid-template-columns:minmax(0,1fr) 310px;gap:20px}.events-grid{gap:12px}.event-card{padding:20px}.card-top{flex-wrap:wrap}.count strong{font-size:44px}.login-layout{gap:54px}.panel{padding:23px}.subscription-settings{grid-template-columns:1fr}.page-hero h1{font-size:29px}}
@media(max-width:900px){.dashboard{grid-template-columns:1fr}.editor-panel{position:static}.editor-panel .two-fields{grid-template-columns:1fr 1fr}.editor-actions{flex-direction:row}.editor-actions .btn{flex:1}.editor-foot{text-align:left}.subscription-grid{grid-template-columns:1fr 1fr;gap:18px}.choices{grid-template-columns:1fr}.mobile-add{display:inline-flex}.list-heading{flex-wrap:wrap}.list-heading .search{margin-left:auto}.login-layout{gap:30px}.login-card{padding:28px}.login-story h1{font-size:37px}.header-actions{gap:12px}.header-nav a{padding:10px}.private-badge{display:none}}
@media(max-width:600px){html{scroll-padding-top:20px}.wrap{width:calc(100% - 36px)}.topbar-inner{min-height:75px;gap:10px}.brand{gap:9px}.brand-mark{width:34px;height:39px;border-radius:10px;font-size:21px}.brand strong{font-size:19px}.brand small{font-size:9px}.header-nav a{padding:8px;font-size:12px}.header-actions{gap:1px}#lock{padding:8px;font-size:12px;min-height:44px}.login-layout{display:block;min-height:0;padding:42px 0 24px}.login-story h1{font-size:34px;line-height:1.45}.login-story>p:not(.eyebrow){font-size:14px;margin:13px 0 24px}.story-art,.story-note{display:none}.login-card{padding:26px 23px;border-radius:22px}.login-card h2{font-size:22px}.login-card>p{font-size:13px;margin-bottom:24px}.login-note{font-size:11px!important}.page-hero{padding:29px 0 25px;display:block}.page-hero h1{font-size:27px;margin-bottom:7px}.page-hero>div>p:last-child{font-size:12px}.date-pill{display:inline-flex;margin-top:16px;font-size:11px;padding:5px 10px}.eyebrow{font-size:10px}.list-heading{gap:12px;margin-bottom:15px}.list-heading h2{font-size:18px}.list-heading .search{order:3;max-width:none;width:100%;background:#fff}.mobile-add{margin-left:auto;min-height:40px;padding:8px 12px;font-size:12px}.events-grid{grid-template-columns:1fr;gap:14px}.event-card{padding:23px}.event-card:before{margin-bottom:17px}.event-card h3{font-size:20px}.card-top{flex-wrap:nowrap}.count{margin-top:20px}.count strong{font-size:52px}.card-actions button{min-height:44px;padding:8px 14px}.panel{padding:23px;border-radius:20px}.dashboard{gap:24px}.editor-panel .two-fields{grid-template-columns:1fr 1fr}.field input,.field select,.field textarea{font-size:16px;padding:12px 10px}.field>label{font-size:12px}.switch-row{font-size:12px}.switch-row input{flex-shrink:0}.subscription-section{margin-top:33px}.section-heading{display:block}.section-heading h2{font-size:21px}.section-heading p{margin-top:6px}.subscription-grid{grid-template-columns:1fr;gap:16px}.choices{grid-template-columns:1fr 1fr;gap:9px}.choice{padding:11px 10px;font-size:12px;gap:7px}.subscription-settings{grid-template-columns:1fr}.subscription-settings fieldset{margin-top:14px}.segmented label span{padding:9px}.footer{margin-top:30px;padding:20px 0 25px;font-size:10px;flex-wrap:wrap;gap:6px}.footer span:last-child{margin-left:auto}.trash-panel{margin-top:12px}.editor-actions{flex-direction:column}.safety-note{font-size:11px}#message{bottom:max(18px,env(safe-area-inset-bottom));width:max-content}.header-nav{gap:0}}
@media(max-width:360px){.wrap{width:calc(100% - 28px)}.header-nav a{padding:8px 5px}.brand small{display:none}.editor-panel .two-fields,.choices{grid-template-columns:1fr}.page-hero h1{font-size:24px}.panel{padding:20px}.event-card{padding:20px}.card-top{flex-wrap:wrap}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{transition:none!important}}
</style></head><body>
<header class="topbar"><div class="wrap topbar-inner"><a class="brand" href="/private" aria-label="日子，私密日历首页"><span class="brand-mark" aria-hidden="true">日</span><span><strong>日子</strong><small>MY LITTLE CALENDAR</small></span></a><div class="header-actions"><span class="private-badge">私密空间</span><nav id="app-nav" class="header-nav" aria-label="页面导航" hidden><a href="#memories">纪念日</a><a href="#subscribe">订阅设置</a></nav><button id="lock" class="btn ghost" hidden>锁定</button></div></div></header>
<main class="wrap">
<section id="login" class="login-layout" aria-labelledby="welcome-title"><div class="login-story"><p class="eyebrow">Small moments, lasting memories</p><h1 id="welcome-title">让重要的日子，<br>一直被记得。</h1><p>记下相遇、生日和每一次心动。<br>让平常的一天，也有值得期待的意义。</p><div class="story-art" aria-hidden="true"><div class="paper"></div><div class="paper front"><span class="paper-heart">♡</span></div></div><span class="story-note">时间向前，记忆留在这里。</span></div><div class="login-card"><p class="eyebrow">Your private space</p><h2>打开你的日历</h2><p>输入访问密钥，回到属于你的纪念日。</p><div class="field"><label for="key">访问密钥</label><input id="key" type="password" autocomplete="off" spellcheck="false" placeholder="输入你的日历访问密钥"></div><button id="unlock" class="btn full">解锁纪念日 <span aria-hidden="true">→</span></button><p class="login-note">纪念日与订阅链接仅在解锁后显示</p></div></section>
<div id="protected" hidden><header class="page-hero"><div><p class="eyebrow">Every day counts</p><h1>日子在走，记忆在这里。</h1><p>珍藏每个重要时刻，看时间慢慢积累。</p></div><p id="today" class="date-pill"></p></header>
<div class="dashboard"><section id="memories" aria-labelledby="memories-title"><div class="list-heading"><h2 id="memories-title">我的纪念日 <span id="event-total" class="number-badge">0</span></h2><label class="sr-only" for="event-search">搜索纪念日</label><input id="event-search" class="search" type="search" placeholder="搜索一个日子…"><a href="#editor" class="btn secondary mobile-add">＋ 添加纪念日</a></div><div id="events" class="events-grid"></div><p id="search-empty" class="empty-state" hidden>没有找到这个日子，换个关键词试试。</p><details class="trash-panel"><summary>回收站 <span id="trash-total" class="number-badge">0</span></summary><div id="trash"></div></details></section>
<section id="editor" class="panel editor-panel" aria-labelledby="editor-title"><p class="eyebrow">A day to remember</p><h2 id="editor-title">添加纪念日</h2><p class="panel-subtitle">把值得记住的那一天，留在这里。</p><div class="field"><label for="event-title">名称 <span style="font-weight:400;color:var(--muted)">· 可带 emoji</span></label><input id="event-title" maxlength="120" placeholder="例如：生日、旅行、第一次见面"></div><div class="two-fields"><div class="field"><label for="event-date">日期（公历）</label><input id="event-date" type="date" min="1900-01-01" max="2100-12-31"></div><div class="field"><label for="event-repeat">重复方式</label><select id="event-repeat"><option value="yearly">每年重复</option><option value="none">不重复（仅当天）</option></select></div></div><div class="daily-setting"><label class="switch-row"><input id="event-daily" type="checkbox" checked>在日历中每天显示累计天数</label><p class="hint">从起始日的 0 天开始累积，跨年不归零。<br>例如：“纪念日名称距离今天已经 N 天了”。</p></div><div class="editor-actions"><button id="save-event" class="btn full">保存纪念日</button><button id="cancel-edit" class="btn secondary" hidden>取消编辑</button></div><p id="editor-status" class="editor-status" role="status"></p><p class="editor-foot">保存后，现有订阅会在下次同步时更新。</p></section></div>
<section id="subscribe" class="subscription-section" aria-labelledby="subscribe-title"><div class="section-heading"><h2 id="subscribe-title">让日历，也记得。</h2><p>选择喜欢的内容，订阅到你的手机或电脑。</p></div><div class="subscription-grid"><div class="panel"><h3>01 · 定制订阅内容</h3><div class="choices"><label class="choice"><input id="anniversaries" type="checkbox" checked>我的纪念日</label><label class="choice"><input id="daily-counts" type="checkbox" checked>每日累计天数</label><label class="choice"><input class="source" type="checkbox" value="holidays" checked>节假日与调休</label><label class="choice"><input class="source" type="checkbox" value="lunar" checked>农历日历</label><label class="choice"><input class="source" type="checkbox" value="solar" checked>二十四节气</label><label class="choice"><input class="source" type="checkbox" value="festivals" checked>普通节日</label><label class="choice"><input class="source" type="checkbox" value="yiji">宜忌日历</label></div><div class="subscription-settings"><div class="field"><label for="years">其他日历的年份范围</label><input id="years" inputmode="numeric" placeholder="留空：当年及后两年"></div><fieldset><legend>图标样式</legend><div class="segmented"><label><input type="radio" name="icons" value="true"><span>带图标 ♡</span></label><label><input type="radio" name="icons" value="false" checked><span>不带图标</span></label></div></fieldset></div><button id="generate" class="btn secondary full">更新订阅链接 <span aria-hidden="true">↗</span></button></div><div class="panel"><h3>02 · 添加到你的日历</h3><div class="steps"><span class="step-number">1</span><div><strong>复制专属链接</strong><p>下方链接包含刚刚选择的日历内容。</p></div></div><div class="steps"><span class="step-number">2</span><div><strong>在日历应用中添加订阅</strong><p>选择“添加订阅日历”，粘贴链接即可。</p></div></div><div class="link-box"><label for="subscription">专属订阅链接</label><textarea id="subscription" readonly spellcheck="false"></textarea><button id="copy" class="btn full">复制订阅链接</button></div><p class="safety-note">链接包含访问密钥，请勿公开分享。更换密钥后，旧链接会失效。</p><details class="details-help"><summary>关于同步和累计天数</summary><p>纪念提醒按你设置的重复方式显示。开启每日累计天数后，日历每天另有一条“名称距离今天已经 N 天了”。累计条目覆盖过去 31 天及未来 93 天，随订阅刷新持续更新；日期按北京时间计算。</p></details></div></div></section></div>
<footer class="footer"><span>把日子过成值得纪念的样子。</span><span>日子 · 私密日历</span></footer></main><p id="message" role="status" aria-live="polite"></p>
<script>
const byId = id => document.getElementById(id);
let accessKey='', revision=0, editingId=null, saving=false, canEdit=false;
function resetEditor() { editingId=null;byId('event-title').value='';byId('event-date').value='';byId('event-repeat').value='yearly';byId('event-daily').checked=true;byId('editor-title').textContent='添加纪念日';byId('cancel-edit').hidden=true; }
function renderState(data) {
 revision=data.revision;canEdit=data.editable;byId('save-event').disabled=!canEdit;byId('editor-status').textContent=canEdit?'':'暂时无法保存，请稍后重试。';
 byId('events').replaceChildren();byId('trash').replaceChildren();byId('today').textContent='今天：'+data.today+'（北京时间）';
 byId('event-total').textContent=data.events.length;byId('trash-total').textContent=(data.trash||[]).length;
 for(const event of data.events) {
  const card=document.createElement('article'),top=document.createElement('div'),title=document.createElement('h3'),badge=document.createElement('span'),start=document.createElement('p'),count=document.createElement('p'),number=document.createElement('strong'),unit=document.createElement('span'),caption=document.createElement('p'),next=document.createElement('p'),daily=document.createElement('p'),actions=document.createElement('div'),edit=document.createElement('button'),remove=document.createElement('button');
  card.className='event-card';card.dataset.search=event.title.toLocaleLowerCase();top.className='card-top';title.textContent=event.title;badge.className='repeat-label';badge.textContent=event.repeat==='none'?'不重复':'每年重复';top.append(title,badge);
  start.className='event-date';start.textContent=event.date+' · 公历';count.className='count';number.textContent=Math.abs(event.elapsedDays).toLocaleString('zh-CN');unit.textContent=event.elapsedDays>=0?'天 · 已经走过':'天 · 即将到来';count.append(number,unit);
  caption.className='elapsed-caption';caption.textContent=event.elapsedDays>=0?event.title+'距离今天已经'+event.elapsedDays+'天了':'距离'+event.title+'还有'+(-event.elapsedDays)+'天';
  next.className='next-date';next.textContent=event.repeat==='none'?(event.nextDate?'仅在 '+event.date+' 当天提醒':'当天提醒已结束，不再重复'):'第 '+event.nextAnniversary+' 周年 · '+event.nextDate+' · '+(event.daysUntil===0?'就是今天':'还有 '+event.daysUntil+' 天');
  daily.className='daily-label'+(event.dailyCount?'':' off');daily.textContent=event.dailyCount?'每天在日历中显示累计天数':'未开启每日累计天数';
  edit.textContent='编辑';edit.disabled=!canEdit;edit.setAttribute('aria-label','编辑 '+event.title);edit.onclick=()=>{if(saving)return;editingId=event.id;byId('event-title').value=event.title;byId('event-date').value=event.date;byId('event-repeat').value=event.repeat;byId('event-daily').checked=event.dailyCount;byId('editor-title').textContent='编辑纪念日';byId('cancel-edit').hidden=false;byId('editor').scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});byId('event-title').focus({preventScroll:true});};
  remove.textContent='移入回收站';remove.className='remove';remove.disabled=!canEdit;remove.setAttribute('aria-label','移入回收站 '+event.title);remove.onclick=()=>mutate({action:'remove',id:event.id});
  actions.className='card-actions';actions.append(edit,remove);card.append(top,start,count,caption,next,daily,actions);byId('events').append(card);
 }
 if(!data.events.length){const empty=document.createElement('div'),heading=document.createElement('strong'),hint=document.createElement('p');empty.className='empty-state';heading.textContent='收藏你的第一个日子';hint.textContent='从一个名字和一个日期开始，留下值得记住的时刻。';empty.append(heading,hint);byId('events').append(empty);}
 for(const event of data.trash||[]) {const row=document.createElement('div'),label=document.createElement('p'),restore=document.createElement('button');row.className='trash-row';label.textContent=event.title+' · '+event.date;restore.textContent='恢复';restore.className='btn secondary';restore.disabled=!canEdit;restore.setAttribute('aria-label','恢复 '+event.title);restore.onclick=()=>mutate({action:'restore',id:event.id});row.append(label,restore);byId('trash').append(row);}
 if(!data.trash?.length)byId('trash').textContent='这里暂时没有纪念日。';
 filterEvents();
}
function filterEvents(){const query=byId('event-search').value.trim().toLocaleLowerCase();let matches=0;for(const card of byId('events').querySelectorAll('.event-card')){card.hidden=!card.dataset.search.includes(query);if(!card.hidden)matches++;}byId('search-empty').hidden=!query||matches>0;}
byId('event-search').addEventListener('input',filterEvents);

async function mutate(change) {
 if(saving||!canEdit)return;saving=true;byId('save-event').disabled=true;byId('editor-status').textContent='正在保存…';
 try {
  const response=await fetch('/private/events',{method:'POST',headers:{Authorization:'Bearer '+accessKey,'Content-Type':'application/json'},body:JSON.stringify({...change,revision}),cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'});
  if(response.status===409){const latest=await fetch('/private/events',{headers:{Authorization:'Bearer '+accessKey},cache:'no-store',credentials:'omit'});if(latest.ok)renderState(await latest.json());throw new Error('其他页面已修改数据，请核对最新列表后再次保存。');}
  if(!response.ok)throw new Error(response.status===400?'请检查名称、日期和重复方式（最多保存 200 条，含回收站）。':response.status===401?'密钥已失效，请重新解锁。':'保存失败，请稍后重试。');
  renderState(await response.json());resetEditor();byId('editor-status').textContent='已保存，订阅会在日历应用下次刷新时更新。';
 }catch(error){byId('editor-status').textContent=error.message;}finally{saving=false;byId('save-event').disabled=!canEdit;}
}
byId('save-event').onclick=()=>{const title=byId('event-title').value.trim(),date=byId('event-date').value;if(!title||!date){byId('editor-status').textContent='请填写名称和日期。';return;}mutate({action:'save',id:editingId,title,date,repeat:byId('event-repeat').value,dailyCount:byId('event-daily').checked});};
byId('event-repeat').onchange=()=>{if(!editingId)byId('event-daily').checked=byId('event-repeat').value==='yearly';};
byId('cancel-edit').onclick=()=>{if(!saving)resetEditor();};

function updateSubscription() {
 const sources=Array.from(document.querySelectorAll('.source:checked')).map(input=>input.value);
 if(!sources.length&&!byId('anniversaries').checked){byId('message').textContent='请至少选择一种日历';byId('subscription').value='';return;}
 const year=byId('years').value.trim();
 if(year&&!/^([0-9]{4})(-[0-9]{4})?$/.test(year)){byId('message').textContent='年份格式示例：2026-2028';byId('subscription').value='';return;}
 const link=new URL('/private/calendar.ics',location.origin);link.searchParams.set('token',accessKey);link.searchParams.set('sources',sources.join(','));link.searchParams.set('anniversaries',String(byId('anniversaries').checked));link.searchParams.set('daily',String(byId('daily-counts').checked));link.searchParams.set('icons',document.querySelector('input[name=icons]:checked').value);if(year)link.searchParams.set('year',year);
 byId('subscription').value=link.href;byId('message').textContent='专属订阅链接已生成';
}
byId('generate').onclick=updateSubscription;
for(const input of document.querySelectorAll('.source,#anniversaries,#daily-counts,input[name=icons],#years'))input.addEventListener('change',()=>{if(accessKey)updateSubscription();});
function lock() { accessKey='';revision=0;canEdit=false;resetEditor();byId('trash').replaceChildren();byId('editor-status').textContent=''; byId('events').replaceChildren(); byId('subscription').value=''; byId('key').value=''; byId('protected').hidden=true; byId('login').hidden=false;byId('app-nav').hidden=true;byId('lock').hidden=true;byId('event-search').value='';byId('search-empty').hidden=true;byId('event-total').textContent='0';byId('trash-total').textContent='0';byId('key').focus(); byId('today').textContent=''; byId('message').textContent=''; }
byId('unlock').onclick = async () => {
  const key=byId('key').value; byId('unlock').disabled=true; byId('message').textContent='正在验证…';
  try {
    const response=await fetch('/private/events', {headers:{Authorization:'Bearer '+key},cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'});
    if(!response.ok) throw new Error(response.status===401?'访问密钥不正确。':response.status===503?'私密日历尚未配置完成。':'暂时无法读取，请稍后再试。');
    const data=await response.json();renderState(data);
    accessKey=key;updateSubscription();
    byId('today').textContent='今天：'+data.today+'（北京时间）'; byId('key').value=''; byId('login').hidden=true;byId('app-nav').hidden=false;byId('lock').hidden=false; byId('protected').hidden=false;window.scrollTo({top:0,behavior:'instant'}); byId('message').textContent='已解锁';
  } catch(error) { byId('message').textContent=error.message; } finally { byId('unlock').disabled=false; }
};
byId('key').onkeydown=event=>{if(event.key==='Enter')byId('unlock').click();};
byId('copy').onclick=async()=>{try{await navigator.clipboard.writeText(byId('subscription').value);byId('message').textContent='订阅链接已复制';byId('copy').textContent='已复制 ✓';setTimeout(()=>byId('copy').textContent='复制订阅链接',2500);}catch{byId('message').textContent='请长按或选中上方链接复制。';}};
byId('lock').onclick=lock; window.addEventListener('pagehide',lock);

let toastTimer;new MutationObserver(()=>{clearTimeout(toastTimer);if(byId('message').textContent)toastTimer=setTimeout(()=>byId('message').textContent='',8000);}).observe(byId('message'),{childList:true});
</script></body></html>`;
}

async function handlePrivateCalendar(request, env, generatePublic) {
  const url = new URL(request.url);
  const write = request.method === 'POST' && url.pathname === '/private/events';
  if (request.method !== 'GET' && request.method !== 'HEAD' && !write) return privateResponse('Method not allowed', 405);
  const page = url.pathname === '/private' || url.pathname === '/private/';
  if (page) return privateResponse(request.method === 'HEAD' ? null : privateCalendarHTML(), 200, 'text/html; charset=utf-8');
  if (url.pathname !== '/private/events' && url.pathname !== '/private/calendar.ics') return privateResponse('Not found', 404);
  if (!env.CALENDAR_TOKEN || env.CALENDAR_TOKEN.length < 32 || (!env.ANNIVERSARIES_JSON && !env.CALENDAR_DB)) return privateResponse('Private calendar not configured', 503);
  const bearer = request.headers.get('Authorization');
  const supplied = bearer?.startsWith('Bearer ') ? bearer.slice(7) : url.searchParams.get('token');
  if (!await privateTokenMatches(supplied, env.CALENDAR_TOKEN)) return privateResponse('Unauthorized', 401);
  if (write && (!bearer?.startsWith('Bearer ') || request.headers.get('Origin') !== url.origin)) return privateResponse('Forbidden', 403);
  try {
    const state = await loadPrivateState(env);
    if (write) return updatePrivateState(request, env, state);
    const events = state.events;
    if (url.pathname === '/private/calendar.ics') {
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
      let ics = privateICS(includeAnniversaries ? events : [], icons, { daily: url.searchParams.get('daily') !== 'false' });
      if (sources.length) {
        if (typeof generatePublic !== 'function') return privateResponse('Calendar generator unavailable', 503);
        const publicICS = await generatePublic({ sources, holidayApi: null, year: range, icons });
        if (!publicICS.startsWith('BEGIN:VCALENDAR') || !publicICS.includes('END:VCALENDAR')) throw new Error('Invalid calendar');
        const personalEvents = ics.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT\r\n/g) || [];
        ics = publicICS.replace(/X-WR-CALNAME:[^\r\n]*/, 'X-WR-CALNAME:我的私密定制日历')
          .replace(/END:VCALENDAR\s*$/, personalEvents.join('') + 'END:VCALENDAR\r\n');
      }
      return privateResponse(request.method === 'HEAD' ? null : ics, 200, 'text/calendar; charset=utf-8');
    }
    return privateStateResponse(state, request.method === 'HEAD');
  } catch {
    return privateResponse('Private calendar configuration error', 503);
  }
}

export default {
  async fetch(request, env, ctx) {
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
