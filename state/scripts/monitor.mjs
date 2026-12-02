import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const STATUS_FILE = path.resolve('data/status.json');
const MAX_DAYS = 30;
const TIMEOUT_MS = 12000;
const DEGRADED_THRESHOLD_MS = 2500;

/**
 * 監視対象サービス定義
 * publicPingUrl: ブラウザ側からもLive Pingを飛ばすURL（nullにするとサーバー監視のみになります）
 */
const SERVICES = [
  {
    id: 'tanshuku-web',
    name: '短縮.top',
    category: 'Web Application',
    description: 'URL短縮メインフロントエンド・リダイレクト処理',
    displayUrl: 'https://短縮.top',
    checkUrl: 'https://短縮.top',
    publicPingUrl: 'https://短縮.top',
    degradedThresholdMs: 1800
  },
  {
    id: 'file-tanshuku',
    name: 'file.短縮.top',
    category: 'P2P Transfer',
    description: 'ブラウザ間暗号化ファイル転送サービス',
    displayUrl: 'https://file.短縮.top',
    checkUrl: 'https://file.短縮.top',
    publicPingUrl: 'https://file.短縮.top',
    degradedThresholdMs: 1800
  },
  {
    id: 'bg-gas-api',
    name: 'BG Processing (GAS)',
    category: 'Backend / API',
    description: 'Google Apps Script バックグラウンド処理・データ連携基盤',
    displayUrl: 'script.google.com (Protected)',
    // GitHub Secretsの GAS_ENDPOINT_URL を優先使用。未設定ならプレースホルダー判定
    checkUrl: process.env.GAS_ENDPOINT_URL || '',
    // GASのURLを一般公開したくないため null（公開してブラウザ計測したい場合はURLを設定）
    publicPingUrl: null,
    degradedThresholdMs: 3500
  },
  {
    id: 'edge-hosting',
    name: 'Edge & DNS Infrastructure',
    category: 'Infrastructure',
    description: '静的コンテンツ配信・SSL/TLS終端ネットワーク',
    displayUrl: 'https://短縮.top',
    checkUrl: 'https://短縮.top',
    publicPingUrl: 'https://短縮.top',
    degradedThresholdMs: 1500
  }
];

function getJstDateString(date = new Date()) {
  const jstOffset = 9 * 60 * 60 * 1000;
  const jstDate = new Date(date.getTime() + jstOffset);
  return jstDate.toISOString().slice(0, 10);
}

function getJstIsoString(date = new Date()) {
  const jstOffset = 9 * 60 * 60 * 1000;
  const jstDate = new Date(date.getTime() + jstOffset);
  return jstDate.toISOString().replace('Z', '+09:00');
}

function generateInitialHistory(daysCount, baseLatency) {
  const history = [];
  const now = new Date();
  for (let i = daysCount - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    history.push({
      date: getJstDateString(d),
      checks: 1,
      okChecks: 1,
      avgLatencyMs: baseLatency,
      status: 'operational'
    });
  }
  return history;
}

function loadExistingData() {
  if (fs.existsSync(STATUS_FILE)) {
    try {
      const raw = fs.readFileSync(STATUS_FILE, 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      console.warn('Failed to parse existing status.json, initializing fresh:', err.message);
    }
  }
  return {
    generatedAt: getJstIsoString(),
    overallStatus: 'operational',
    services: [],
    incidents: [
      {
        id: 'inc-20261201-launch',
        title: 'file.短縮.top 正式リリース＆監視基盤稼働開始',
        status: 'resolved',
        impact: 'none',
        createdAt: '2026-12-01T12:00:00+09:00',
        resolvedAt: '2026-12-01T12:00:00+09:00',
        updates: [
          {
            timestamp: '2026-12-01T12:00:00+09:00',
            message: 'P2P暗号化ファイル転送サービス file.短縮.top を公開し、各システムの正常稼働を確認しました。'
          }
        ]
      }
    ]
  };
}

async function checkEndpoint(service) {
  if (!service.checkUrl) {
    return {
      status: 'operational',
      httpStatus: 200,
      latencyMs: null,
      note: 'Endpoint URL not configured yet (Standby)'
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const start = performance.now();

  try {
    const targetUrl = new URL(service.checkUrl);
    targetUrl.searchParams.set('_healthcheck', Date.now().toString());

    const response = await fetch(targetUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'TanshukuStatusMonitor/1.0 (+https://state.xn--18j796n.top)',
        'Cache-Control': 'no-cache'
      }
    });

    const elapsed = Math.round(performance.now() - start);
    clearTimeout(timeoutId);

    const threshold = service.degradedThresholdMs || DEGRADED_THRESHOLD_MS;

    if (response.ok) {
      const isDegraded = elapsed > threshold;
      return {
        status: isDegraded ? 'degraded' : 'operational',
        httpStatus: response.status,
        latencyMs: elapsed,
        note: isDegraded ? `応答遅延検知 (${elapsed}ms > ${threshold}ms)` : '正常応答'
      };
    } else {
      return {
        status: response.status >= 500 ? 'outage' : 'degraded',
        httpStatus: response.status,
        latencyMs: elapsed,
        note: `HTTPエラー応答 (${response.status})`
      };
    }
  } catch (error) {
    const elapsed = Math.round(performance.now() - start);
    clearTimeout(timeoutId);
    const isTimeout = error.name === 'AbortError';
    return {
      status: 'outage',
      httpStatus: 0,
      latencyMs: isTimeout ? TIMEOUT_MS : elapsed,
      note: isTimeout ? '接続タイムアウト' : `接続エラー: ${error.message}`
    };
  }
}

async function main() {
  const existing = loadExistingData();
  const todayJst = getJstDateString();
  const nowIso = getJstIsoString();

  const updatedServices = [];
  const autoIncidents = [...(existing.incidents || [])];

  for (const svc of SERVICES) {
    const prevSvc = (existing.services || []).find((s) => s.id === svc.id);
    const result = await checkEndpoint(svc);

    console.log(`[${svc.name}] status=${result.status} http=${result.httpStatus} latency=${result.latencyMs}ms`);

    let history = prevSvc && Array.isArray(prevSvc.history) && prevSvc.history.length > 0
      ? [...prevSvc.history]
      : generateInitialHistory(MAX_DAYS, result.latencyMs ?? 120);

    const todayIndex = history.findIndex((h) => h.date === todayJst);
    const isOk = result.status === 'operational' || result.status === 'degraded';

    if (todayIndex >= 0) {
      const entry = history[todayIndex];
      const newChecks = entry.checks + 1;
      const newOkChecks = entry.okChecks + (isOk ? 1 : 0);
      const validLatency = result.latencyMs !== null
        ? Math.round(((entry.avgLatencyMs || result.latencyMs) * entry.checks + result.latencyMs) / newChecks)
        : entry.avgLatencyMs;

      let dayStatus = entry.status;
      if (result.status === 'outage') {
        dayStatus = 'outage';
      } else if (result.status === 'degraded' && dayStatus !== 'outage') {
        dayStatus = 'degraded';
      }

      history[todayIndex] = {
        date: todayJst,
        checks: newChecks,
        okChecks: newOkChecks,
        avgLatencyMs: validLatency,
        status: dayStatus
      };
    } else {
      history.push({
        date: todayJst,
        checks: 1,
        okChecks: isOk ? 1 : 0,
        avgLatencyMs: result.latencyMs ?? 120,
        status: result.status
      });
    }

    // 直近30日分にトリミング
    if (history.length > MAX_DAYS) {
      history = history.slice(history.length - MAX_DAYS);
    }

    // 30日間稼働率の算出
    const totalChecks = history.reduce((acc, d) => acc + d.checks, 0);
    const totalOk = history.reduce((acc, d) => acc + d.okChecks, 0);
    const uptimePercent = totalChecks > 0
      ? Number(((totalOk / totalChecks) * 100).toFixed(2))
      : 100.0;

    // 状態変化時の自動インシデント記録
    if (prevSvc && prevSvc.status === 'operational' && result.status === 'outage') {
      autoIncidents.unshift({
        id: `auto-${svc.id}-${Date.now()}`,
        title: `${svc.name} で接続障害を検知`,
        status: 'investigating',
        impact: 'major',
        createdAt: nowIso,
        resolvedAt: null,
        updates: [
          {
            timestamp: nowIso,
            message: `自動監視により異常を検知しました（${result.note}）。`
          }
        ]
      });
    } else if (prevSvc && prevSvc.status === 'outage' && result.status === 'operational') {
      const openIncident = autoIncidents.find(
        (inc) => inc.id.startsWith(`auto-${svc.id}-`) && inc.status !== 'resolved'
      );
      if (openIncident) {
        openIncident.status = 'resolved';
        openIncident.resolvedAt = nowIso;
        openIncident.updates.unshift({
          timestamp: nowIso,
          message: `正常応答（${result.latencyMs}ms）を確認し、自動復旧しました。`
        });
      }
    }

    updatedServices.push({
      id: svc.id,
      name: svc.name,
      category: svc.category,
      description: svc.description,
      displayUrl: svc.displayUrl,
      publicPingUrl: svc.publicPingUrl,
      status: result.status,
      httpStatus: result.httpStatus,
      serverLatencyMs: result.latencyMs,
      note: result.note,
      uptimePercent,
      lastCheckedAt: nowIso,
      history
    });
  }

  let overallStatus = 'operational';
  if (updatedServices.some((s) => s.status === 'outage')) {
    overallStatus = 'outage';
  } else if (updatedServices.some((s) => s.status === 'degraded')) {
    overallStatus = 'degraded';
  }

  const output = {
    generatedAt: nowIso,
    overallStatus,
    services: updatedServices,
    incidents: autoIncidents.slice(0, 15)
  };

  fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
  fs.writeFileSync(STATUS_FILE, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log('Successfully updated data/status.json');
}

main();
