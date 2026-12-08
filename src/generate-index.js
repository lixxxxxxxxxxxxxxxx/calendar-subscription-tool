#!/usr/bin/env node
/**
 * 生成订阅管理页面 index.html
 * 用法：node src/generate-index.js <outputDir> <repoOwner> <repoName> <timestamp>
 *
 * 此脚本生成的 HTML 需与以下文件保持界面一致：
 *   - calendar-miniprogram/pages/index/index.wxml (小程序界面)
 *   - src/worker.js 中的 renderHTML() 函数 (CF Workers 界面)
 */

const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');

const outputDir = process.argv[2] || 'output';
const repoOwner = process.argv[3] || process.env.GITHUB_REPOSITORY_OWNER || 'JwOKR';
const repoName = process.argv[4] || process.env.GITHUB_REPOSITORY_NAME || 'calendar-subscription-tool';
const timestamp = process.argv[5] || new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

const repoFullName = `${repoOwner}/${repoName}`;
const repoUrl = `https://${repoOwner}.github.io/${repoName}`;
const workersUrl = 'https://calendar-subscription-tool.2156391741.workers.dev';
const currentYear = dayjs().year();
const startYear = currentYear - 5;
const endYear = currentYear + 2;

/**
 * 生成单链接 HTML（带 data-icon / data-noicon / data-webcal-icon / data-webcal-noicon 属性，由切换开关控制显示）
 * @param {string} fileBase - 文件名基础（不含扩展名，不含 -noicon 后缀）
 * @returns {string} HTML 片段
 */
function singleLink(fileBase) {
  const withIcon = `${repoUrl}/${fileBase}.ics`;
  const noIcon = `${repoUrl}/${fileBase}-noicon.ics`;
  const webcalWithIcon = `webcal://${repoOwner}.github.io/${repoName}/${fileBase}.ics`;
  const webcalNoIcon = `webcal://${repoOwner}.github.io/${repoName}/${fileBase}-noicon.ics`;
  return `
                    <div class="url-label" id="label-${fileBase}">📝 无图标版（HTTPS）</div>
                    <div class="subscription-url" onclick="copyUrl(this)" data-icon="${withIcon}" data-noicon="${noIcon}" data-webcal-icon="${webcalWithIcon}" data-webcal-noicon="${webcalNoIcon}">${noIcon}</div>`;
}

/**
 * 生成分区卡片 HTML
 * @param {string} id       - 订阅源标识（用于 label-${id}）
 * @param {string} icon     - 卡片标题图标
 * @param {string} title    - 卡片标题文本
 * @param {string} desc     - 描述文字
 * @param {string} fileBase - ICS 文件名基础
 * @param {string} [preview] - 可选：预览内容 HTML
 * @returns {string}
 */
function card(id, icon, title, desc, fileBase, preview) {
  const previewHtml = preview
    ? `                <div class="preview-toggle" onclick="togglePreview(this)">▾ 查看包含内容</div>\n                <div class="preview-content">\n${preview}\n                </div>`
    : '';
  return `            <div class="card">
                <h3>${icon} ${title} <span class="version-label">（无图标版）</span></h3>
                <p>${desc}</p>
                ${singleLink(fileBase)}
${previewHtml}
            </div>`;
}

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>📅 日历订阅源</title>
    <style>
        * { margin:0; padding:0; box-sizing:border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); min-height:100vh; padding:20px; }
        .container { max-width:800px; margin:0 auto; }
        .header-card { background:white; border-radius:20px; padding:40px; margin-bottom:20px; box-shadow:0 20px 60px rgba(0,0,0,0.3); text-align:center; }
        h1 { color:#667eea; margin-bottom:10px; font-size:28px; }
        .update-time { color:#999; font-size:14px; margin-bottom:8px; }
        .year-range-badge { display:inline-block; background:linear-gradient(135deg, #667eea 0%, #764ba2 100%); color:white; padding:4px 14px; border-radius:12px; font-size:13px; font-weight:600; }
        .section-title { color:white; font-size:20px; font-weight:700; margin:30px 0 15px 5px; text-shadow:0 2px 4px rgba(0,0,0,0.2); }
        .card { background:white; border-radius:16px; padding:24px; margin-bottom:15px; border-left:5px solid #667eea; box-shadow:0 4px 12px rgba(0,0,0,0.1); transition:transform 0.2s, box-shadow 0.2s; }
        .card:hover { transform:translateX(6px); box-shadow:0 8px 20px rgba(0,0,0,0.15); }
        .card h3 { color:#333; margin-bottom:8px; font-size:17px; }
        .card p { color:#666; font-size:14px; margin-bottom:14px; line-height:1.5; }
        .card.a-allinone { border-left-color:#48bb78; background:linear-gradient(135deg, #f0fff4 0%, #c6f6d5 100%); }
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
        code { background:#f0f0f0; padding:2px 8px; border-radius:4px; font-size:13px; color:#d63384; }
        .tab-bar { display:flex; border-bottom:2px solid rgba(255,255,255,0.3); margin-bottom:20px; }
        .tab { padding:12px 24px; cursor:pointer; color:rgba(255,255,255,0.7); font-weight:500; border-bottom:2px solid transparent; margin-bottom:-2px; transition:all 0.2s; }
        .tab.active { color:white; border-bottom-color:white; font-weight:600; }
        .tab-content { display:none; }
        .tab-content.active { display:block; }
        .copy-toast { position:fixed; bottom:30px; left:50%; transform:translateX(-50%) translateY(100px); background:#333; color:white; padding:12px 24px; border-radius:10px; font-size:14px; transition:transform 0.3s; z-index:999; }
        .copy-toast.show { transform:translateX(-50%) translateY(0); }
        .footer { text-align:center; color:rgba(255,255,255,0.8); font-size:13px; margin-top:30px; padding-bottom:20px; }
        .footer a { color:white; text-decoration:underline; }
        ul { color:#666; font-size:14px; line-height:1.8; margin-top:8px; padding-left:20px; }

        /* 图标切换开关 */
        .icon-toggle { display:flex; align-items:center; justify-content:center; gap:16px; background:white; border-radius:16px; padding:16px 24px; margin-bottom:20px; box-shadow:0 4px 12px rgba(0,0,0,0.08); flex-wrap:wrap; }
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

        /* 协议切换开关 */
        .protocol-toggle { display:flex; align-items:center; justify-content:center; gap:16px; background:white; border-radius:16px; padding:16px 24px; margin-bottom:20px; box-shadow:0 4px 12px rgba(0,0,0,0.08); flex-wrap:wrap; }

        /* Workers 横幅 */
        .workers-banner { background:linear-gradient(135deg, #f6e05e 0%, #ed8936 100%); border-radius:12px; padding:16px 20px; margin-bottom:20px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; box-shadow:0 4px 12px rgba(0,0,0,0.15); }
        .workers-banner span { color:#744210; font-weight:600; font-size:14px; }
        .workers-banner a { background:white; color:#c05621; padding:8px 18px; border-radius:8px; text-decoration:none; font-weight:600; font-size:13px; box-shadow:0 2px 6px rgba(0,0,0,0.1); transition:all 0.2s; }
        .workers-banner a:hover { transform:translateY(-1px); box-shadow:0 4px 10px rgba(0,0,0,0.15); }

        /* 预览折叠 */
        .preview-toggle { color:#667eea; cursor:pointer; font-size:13px; font-weight:500; margin-top:4px; display:inline-flex; align-items:center; gap:4px; user-select:none; }
        .preview-toggle:hover { color:#5a67d8; }
        .preview-content { display:none; margin-top:10px; background:#f8f9fa; border-radius:8px; padding:12px 16px; }
        .preview-content.show { display:block; }
        .preview-content ul { margin-top:0; margin-bottom:0; padding-left:16px; }
        .preview-content li { margin-bottom:2px; }

        /* 合并源标签 */
        .merge-tags { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px; }
        .merge-tag { background:rgba(72,187,120,0.15); color:#2f855a; padding:3px 10px; border-radius:8px; font-size:12px; font-weight:600; }

        /* 更新时间脉冲 */
        .pulse-dot { display:inline-block; width:8px; height:8px; background:#48bb78; border-radius:50%; margin-right:6px; animation:pulse 2s infinite; }
        @keyframes pulse { 0%,100%{ opacity:1; } 50%{ opacity:0.4; } }
    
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
            <div class="update-time"><span class="pulse-dot"></span>🤖 自动更新 · 每天北京时间凌晨 2 点 · 最后生成: ${timestamp}</div>
            <div style="margin-top:12px;">
                <span class="year-range-badge">📅 覆盖年份：${startYear} - ${endYear}</span>
            </div>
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

        <!-- CF Workers 横幅 -->
        <div class="workers-banner">
            <span>⚡ 想要实时定制？试试 Cloudflare Workers 版本，支持动态参数！</span>
            <a href="${workersUrl}" target="_blank">前往 Workers 版 →</a>
        </div>

        <!-- 标签栏 -->
        <div class="tab-bar">
            <div class="tab active" onclick="switchTab(0)">📡 订阅日历</div>
            <div class="tab" onclick="switchTab(1)">👁️ 预览事件</div>
            <div class="tab" onclick="switchTab(2)">⚙️ 定制我的日历</div>
            <div class="tab" onclick="switchTab(3)">📱 使用教程</div>
        </div>

        <!-- 订阅标签页 -->
        <div id="tab-0" class="tab-content active">
            <!-- 🃏 推荐 -->
            <div class="section-title">🃏 推荐</div>
            <div class="card a-allinone">
                <h3>🚀 全能日历 <span class="version-label">（无图标版）</span> <span class="badge" style="background:#48bb78;">ALL-IN-ONE</span></h3>
                <p>合并所有日历源，一个订阅搞定所有</p>
                <div class="merge-tags">
                    <span class="merge-tag">🇨🇳 中国节假日</span>
                    <span class="merge-tag">🌙 农历日历</span>
                    <span class="merge-tag">☀️ 二十四节气</span>
                    <span class="merge-tag">🎉 普通节日</span>
                </div>
                ${singleLink('all-in-one')}
            </div>

            <!-- 📋 宜忌日历 -->
            <div class="section-title">📋 宜忌日历</div>
            ${card('yi-ji', '📋', '宜忌日历', '每日宜忌 + 吉神凶煞（传统黄历）', 'yi-ji',
            `                    <ul>
                        <li>✅ 每日宜（嫁娶、出行、搬家、开业等）</li>
                        <li>❌ 每日忌（诸事不宜等）</li>
                        <li>📅 每天 1 条事件，全年 365/366 条</li>
                    </ul>`)}
            <!-- 🇨🇳 中国节假日 · 农历 · 节气 · 节日 -->
            <div class="section-title">🇨🇳 中国节假日 · 农历 · 节气 · 节日</div>
            ${card('china-holidays', '🇨🇳', '中国节假日', '国务院办公厅发布的法定节假日 + 调休安排', 'china-holidays',
            `                    <ul>
                        <li>🎉 法定假期事件（元旦、春节、清明、劳动、端午、中秋、国庆）</li>
                        <li>💼 调休补班日（春节前/后补班、国庆前/后补班等）</li>
                        <li>📅 覆盖 ${startYear}-${endYear} 年，共约 80+ 条事件</li>
                    </ul>`)}
            ${card('lunar-calendar', '🌙', '农历日历', '农历日期 + 传统节日（春节、中秋、端午等）', 'lunar-calendar',
            `                    <ul>
                        <li>🌙 每月初一标记（农历正月 ~ 腊月）</li>
                        <li>🏮 传统节日（除夕、春节、元宵、端午、七夕、中秋、重阳、腊八、小年）</li>
                        <li>🐉 龙抬头、七夕节等特色节日</li>
                    </ul>`)}
            ${card('solar-terms', '☀️', '二十四节气', '完整二十四节气，精准到分钟', 'solar-terms',
            `                    <ul>
                        <li>🌿 春：立春、雨水、惊蛰、春分、清明、谷雨</li>
                        <li>🌿 夏：立夏、小满、芒种、夏至、小暑、大暑</li>
                        <li>🌿 秋：立秋、处暑、白露、秋分、寒露、霜降</li>
                        <li>🌿 冬：立冬、小雪、大雪、冬至、小寒、大寒</li>
                    </ul>`)}
            ${card('festivals', '🎉', '普通节日', '公历节日 + 国际节日 + 动态日期节日', 'festivals',
            `                    <ul>
                        <li>🇨🇳 中国节日（元旦、妇女节、植树节、青年节、儿童节、建军节、教师节等）</li>
                        <li>🌍 国际节日（情人节、愚人节、圣诞节、万圣节等）</li>
                        <li>📅 动态日期节日（母亲节、父亲节、感恩节等）</li>
                    </ul>`)}
        </div>


        <!-- 预览标签页 -->
        <div id="tab-1" class="tab-content">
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
                        <div class="preview-stats" id="preview-stats"></div>
                    </div>
                    <div id="preview-list" class="preview-list"></div>
                </div>
            </div>
        </div>

        <!-- 定制标签页 -->
        <div id="tab-2" class="tab-content">
            <div class="guide-card">
                <h2>⚙️ 定制我的日历</h2>
                <p style="color:#666; margin-bottom:24px; line-height:1.6;">以下配置通过 <a href="${workersUrl}" target="_blank" style="color:#667eea;">Cloudflare Workers</a> 实时生成日历，支持灵活定制：</p>
                <!-- 配置表单 -->
                <div style="background:#f8f9fa; padding:20px; border-radius:12px; margin-bottom:20px;">
                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:6px;">📡 自定义节假日 API（可选）</label>
                        <input type="text" id="holidayApi" placeholder="例如：https://timor.tech/api/holiday/year/{year}" value="https://timor.tech/api/holiday/year/{year}" style="width:100%; padding:10px; border:2px solid #e9ecef; border-radius:8px; font-size:14px;">
                        <small style="color:#999; margin-top:4px; display:block;">留空使用默认 API。{year} 会被替换为年份。</small>
                    </div>

                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:8px;">📋 选择要包含的订阅源</label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;">
                            <input type="checkbox" id="src-holidays" checked style="margin-right:8px;"> 🇨🇳 中国节假日（法定假日 + 调休）
                        </label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;">
                            <input type="checkbox" id="src-lunar" checked style="margin-right:8px;"> 🌙 农历日历
                        </label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;">
                            <input type="checkbox" id="src-solar" checked style="margin-right:8px;"> ☀️ 二十四节气
                        </label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;">
                            <input type="checkbox" id="src-yiji" style="margin-right:8px;"> 📋 宜忌日历
                        </label>
                        <label style="display:block; margin-bottom:8px; cursor:pointer;">
                            <input type="checkbox" id="src-festivals" checked style="margin-right:8px;"> 🎉 普通节日
                        </label>
                    </div>

                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:6px;">📅 年份范围</label>
                        <input type="text" id="yearRange" value="${currentYear}-${currentYear + 2}" placeholder="例如：${startYear}-${endYear}" style="width:200px; padding:10px; border:2px solid #e9ecef; border-radius:8px; font-size:14px;">
                    </div>

                    <div style="margin-bottom:16px;">
                        <label style="display:block; color:#333; font-weight:600; margin-bottom:8px;">🎨 事件名称显示图标</label>
                        <label style="display:inline-flex; align-items:center; cursor:pointer; margin-right:20px;">
                            <input type="radio" name="icons" value="true" checked style="margin-right:6px;"> 显示 emoji 图标（🎉 元旦（假期））
                        </label>
                        <label style="display:inline-flex; align-items:center; cursor:pointer;">
                            <input type="radio" name="icons" value="false" style="margin-right:6px;"> 不显示图标（元旦（假期））
                        </label>
                    </div>

                    <button onclick="generateCustomSubscription()" class="btn btn-primary" style="width:100%;">🚀 生成我的订阅链接</button>
                </div>

                <!-- 生成的订阅链接 -->
                <div id="custom-result" style="display:none; background:linear-gradient(135deg, #f0fff4 0%, #c6f6d5 100%); padding:20px; border-radius:12px; border-left:5px solid #48bb78;">
                    <h4 style="color:#2f855a; margin-bottom:10px;">✅ 你的个性化订阅链接已生成！</h4>
                    <div class="subscription-url" id="custom-url" onclick="copyUrl(this)"></div>
                    <p style="color:#666; font-size:13px; margin-top:8px;">💡 将此链接添加到你的日历应用（iOS 日历、Google Calendar、Outlook 等）</p>
                </div>
            </div>

            <!-- 高级选项：Fork 模板 -->
            <div class="guide-card" style="margin-top:20px;">
                <h2>🔧 高级选项：完整定制</h2>
                <p style="color:#666; margin-bottom:16px; line-height:1.6;">如果你需要更完整的定制（修改节日列表、添加自定义节日等），可以 fork 此仓库：</p>
                <a href="https://github.com/new?template=${repoFullName}" target="_blank" class="btn btn-primary">🍴 Fork 此仓库</a>
            </div>
        </div>

        <!-- 教程标签页 -->
        <div id="tab-3" class="tab-content">
            <div class="guide-card">
                <h2>📱 如何订阅日历？</h2>
                <p style="color:#666; margin-bottom:20px; line-height:1.6;">将上方的订阅链接复制，然后按照你使用的日历应用进行操作：</p>

                <div class="step">
                    <div class="step-num">1</div>
                    <div class="step-content">
                        <h4>🍎 iOS / iPadOS</h4>
                        <p>打开「设置」→「日历」→「账户」→「添加日历账户」→「订阅日历」→ 粘贴链接 → 存储</p>
                    </div>
                </div>

                <div class="step">
                    <div class="step-num">2</div>
                    <div class="step-content">
                        <h4>🖥️ Android (Google Calendar)</h4>
                        <p>在手机浏览器打开 <a href="https://calendar.google.com" target="_blank" style="color:#667eea;">calendar.google.com</a> → 左上角 ☰ → 设置 → 添加日历 → 通过 URL → 粘贴链接</p>
                    </div>
                </div>

                <div class="step">
                    <div class="step-num">3</div>
                    <div class="step-content">
                        <h4>📧 Outlook</h4>
                        <p>打开 Outlook 网页版 → 日历 →「添加日历」→「从互联网订阅」→ 粘贴链接 → 确认</p>
                    </div>
                </div>

                <div class="step">
                    <div class="step-num">4</div>
                    <div class="step-content">
                        <h4>🐧 macOS 日历</h4>
                        <p>打开「日历」App → 菜单栏「文件」→「新建日历订阅」→ 粘贴链接 → 订阅</p>
                    </div>
                </div>

                <div class="step">
                    <div class="step-num">5</div>
                    <div class="step-content">
                        <h4>🪟 Windows 日历</h4>
                        <p>打开「设置」→「账户」→「管理账户」→「添加账户」→「订阅日历」→ 粘贴链接</p>
                    </div>
                </div>
            </div>

            <div class="guide-card">
                <h2>❓ 常见问题</h2>
                <div style="margin-bottom:16px;">
                    <h4 style="color:#333; margin-bottom:6px;">订阅后多久更新？</h4>
                    <p style="color:#666; font-size:14px; line-height:1.6;">本站静态文件每天北京时间凌晨 2 点自动更新。如需实时生成，请使用 <a href="${workersUrl}" target="_blank" style="color:#667eea;">Cloudflare Workers 版本</a>。</p>
                </div>
                <div style="margin-bottom:16px;">
                    <h4 style="color:#333; margin-bottom:6px;">订阅后看不到日历事件？</h4>
                    <p style="color:#666; font-size:14px; line-height:1.6;">请检查日历应用中是否已启用该订阅日历（在「日历」列表中勾选显示）。部分应用同步可能需要几分钟。</p>
                </div>
                <div style="margin-bottom:16px;">
                    <h4 style="color:#333; margin-bottom:6px;">「带图标」和「纯文字」有什么区别？</h4>
                    <p style="color:#666; font-size:14px; line-height:1.6;">带图标版在事件名称前加 emoji 前缀（如 🎉 元旦），在日历中更醒目。纯文字版去除所有 emoji（如 元旦），适合偏好简洁显示的用户。两版内容完全相同，只是显示样式不同。</p>
                </div>
                <div>
                    <h4 style="color:#333; margin-bottom:6px;">静态版和 Workers 版有什么区别？</h4>
                    <p style="color:#666; font-size:14px; line-height:1.6;">静态版每天更新一次，链接稳定。Workers 版实时生成，支持 <code>icons=false</code>、自定义年份范围等动态参数。推荐日常使用静态版，需要定制时用 Workers 版。</p>
                </div>
            </div>
        </div>

        <div class="footer">
            <p>🤖 由 GitHub Actions 自动生成 | <a href="https://github.com/${repoFullName}" target="_blank">GitHub 仓库</a> | <a href="${workersUrl}" target="_blank">Workers 版本</a></p>
            <p style="margin-top:8px;">💡 点击订阅链接可复制 · <a href="#" onclick="switchTab(2);return false;">定制我的日历</a> · <a href="#" onclick="switchTab(3);return false;">使用教程</a></p>
        </div>
    </div>

    <div class="copy-toast" id="copyToast">✅ 已复制到剪贴板！</div>

    <script>
        const workersUrl = ${JSON.stringify(workersUrl)};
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

        function switchTab(index) {
            document.querySelectorAll('.tab').forEach((t, i) => {
                t.classList.toggle('active', i === index);
            });
            document.querySelectorAll('.tab-content').forEach((c, i) => {
                c.classList.toggle('active', i === index);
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

        function togglePreview(el) {
            const content = el.nextElementSibling;
            content.classList.toggle('show');
            el.textContent = content.classList.contains('show') ? '▴ 收起内容' : '▾ 查看包含内容';
        }

        function generateCustomSubscription() {
            const holidayApi = document.getElementById('holidayApi').value.trim();
            const yearRange = document.getElementById('yearRange').value.trim();
            const showIcons = document.querySelector('input[name="icons"]:checked').value === 'true';

            const sources = [];
            if (document.getElementById('src-holidays').checked) sources.push('holidays');
            if (document.getElementById('src-lunar').checked) sources.push('lunar');
            if (document.getElementById('src-solar').checked) sources.push('solar');
            if (document.getElementById('src-yiji').checked) sources.push('yiji');
            if (document.getElementById('src-festivals').checked) sources.push('festivals');

            if (sources.length === 0) {
                alert('请至少选择一个订阅源！');
                return;
            }

            let apiUrl = workersUrl + '/api/calendar?sources=' + sources.join(',');
            if (holidayApi) {
                apiUrl += '&holidayApi=' + encodeURIComponent(holidayApi);
            }
            if (yearRange) {
                apiUrl += '&year=' + encodeURIComponent(yearRange);
            }
            if (!showIcons) {
                apiUrl += '&icons=false';
            }

            // 根据当前协议模式生成链接
            let displayUrl = apiUrl;
            if (protocolMode === 'webcal') {
                displayUrl = apiUrl.replace('https://', 'webcal://');
            }

            const resultDiv = document.getElementById('custom-result');
            const urlDiv = document.getElementById('custom-url');
            urlDiv.textContent = displayUrl;
            urlDiv.dataset.https = apiUrl;
            urlDiv.dataset.webcal = apiUrl.replace('https://', 'webcal://');
            resultDiv.style.display = 'block';
            resultDiv.scrollIntoView({ behavior: 'smooth' });
        }

        // 预览功能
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

            var apiUrl = workersUrl + '/api/preview?sources=' + sources.join(',') + '&limit=' + limit;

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
                        'holiday': '#e74c3c',
                        'lunar': '#3498db',
                        'solar': '#f39c12',
                        'yiji': '#9b59b6',
                        'festival': '#e91e63'
                    };

                    var html = '';
                    data.events.forEach(function(ev) {
                        var today = new Date();
                        today.setHours(0, 0, 0, 0);
                        var evDate = new Date(ev.date + 'T00:00:00');
                        var diffDays = Math.ceil((evDate - today) / (1000 * 60 * 60 * 24));
                        var daysText = diffDays === 0 ? '今天' :
                                       diffDays === 1 ? '明天' :
                                       diffDays > 0 ? diffDays + '天后' : Math.abs(diffDays) + '天前';

                        var typeLabel = typeLabels[ev.type] || ev.type;
                        var typeColor = typeColors[ev.type] || '#666';

                        html += '<div class="preview-item">';
                        html += '<div class="preview-date' + (ev.type === 'holiday' ? ' holiday' : '') + '">';
                        html += ev.date;
                        html += '</div>';
                        html += '<div class="preview-info">';
                        html += '<div class="preview-summary">' + ev.summary + '</div>';
                        html += '<div class="preview-meta">';
                        html += '<span class="preview-type" style="background:' + typeColor + '">' + typeLabel + '</span>';
                        html += '<span class="preview-countdown">' + daysText + '</span>';
                        html += '</div></div></div>';
                    });

                    listDiv.innerHTML = html;

                    var typeCounts = {};
                    data.events.forEach(function(ev) {
                        typeCounts[ev.type] = (typeCounts[ev.type] || 0) + 1;
                    });

                    var statsText = '共 ' + data.total + ' 个事件';
                    var typeStats = Object.keys(typeCounts)
                        .map(function(type) { return (typeLabels[type] || type) + ': ' + typeCounts[type]; })
                        .join(' | ');
                    statsText += ' · ' + typeStats;
                    statsDiv.textContent = statsText;
                })
                .catch(function(err) {
                    previewBtn.disabled = false;
                    previewBtn.textContent = '🔍 获取预览';
                    listDiv.innerHTML = '<div class="preview-error">❌ 请求失败: ' + err.message + '</div>';
                    statsDiv.textContent = '';
                });
        }
    </script>
</body>
</html>`;

const outputPath = path.join(outputDir, 'index.html');
fs.writeFileSync(outputPath, html, 'utf8');
console.log(`✅ index.html 已生成: ${outputPath}`);
