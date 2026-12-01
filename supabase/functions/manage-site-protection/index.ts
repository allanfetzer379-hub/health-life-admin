const allowedOrigins = new Set([
  'https://vortexes.top',
  'https://www.vortexes.top',
  'https://allanfetzer379-hub.github.io',
]);
const maxAddresses = 30;
const maxExpressionLength = 4096;
const ruleRef = 'nk_landing_protection';
const ruleDescription = 'NK landing protection (managed by NK admin)';
const transformPhase = 'http_request_late_transform';
const legacyEntrypoint = '/phases/http_request_firewall_custom/entrypoint';
const redirectMarker = 'x-nk-access-redirect';
const phoneFilter = '(http.user_agent contains "iPhone" or (http.user_agent contains "Android" and http.user_agent contains "Mobile"))';
const botFilter = 'cf.verified_bot_category in {"AI Crawler" "AI Assistant"}';

const protectionSites = {
  ateliser: {
    hosts: ['ateliser.top', 'www.ateliser.top'],
    zoneEnvironment: 'NK_CLOUDFLARE_ZONE_ID',
    tokenEnvironment: 'NK_CLOUDFLARE_WAF_TOKEN',
  },
  intaglios: {
    hosts: ['intaglios.top', 'www.intaglios.top'],
    zoneEnvironment: 'NK_CLOUDFLARE_INTAGLIOS_ZONE_ID',
    tokenEnvironment: 'NK_CLOUDFLARE_INTAGLIOS_WAF_TOKEN',
  },
} as const;
type SiteId = keyof typeof protectionSites;

type Protection = { enabled: boolean; whitelist: string[]; vpnEnabled: boolean };
type AppliedProtection = { settings: Protection; vpnExits: string[] };
type CloudflareRule = {
  id: string;
  ref?: string;
  action: string;
  enabled: boolean;
  expression: string;
  action_parameters?: {
    headers?: Record<string, { operation?: string; value?: string; expression?: string }>;
  };
};
type CloudflareRuleset = { id: string; rules?: CloudflareRule[] };

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function normalizeAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const address = value.trim();
  if (/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(address)) {
    return address.split('.').every(part => Number(part) <= 255) ? address : null;
  }
  if (!address.includes(':') || !/^[0-9a-f:.]{2,45}$/i.test(address)) return null;
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

function normalizeWhitelist(values: unknown[]): string[] {
  if (values.length > maxAddresses) {
    throw new RequestError(400, `白名单最多支持 ${maxAddresses} 个 IP 地址。`);
  }
  const addresses = values.map(normalizeAddress);
  if (addresses.some(address => address === null)) {
    throw new RequestError(400, '请输入有效的 IPv4 或 IPv6 地址，每项填写一个完整 IP。');
  }
  return [...new Set(addresses as string[])];
}

function readVpnExits(): string[] {
  const configured = Deno.env.get('NK_TW_VPN_IPS') ?? '';
  const exits = configured.split(/[\s,]+/).filter(Boolean).map(normalizeAddress);
  if (!exits.length || exits.some(ip => ip === null)) {
    throw new RequestError(503, 'VPN 拦截名单尚未配置或包含无效 IP。');
  }
  return [...new Set(exits as string[])];
}

function requestedSite(request: Request): SiteId {
  const sites = new URL(request.url).searchParams.getAll('site');
  if (!sites.length) return 'ateliser';
  if (sites.length !== 1 || !Object.hasOwn(protectionSites, sites[0])) {
    throw new RequestError(400, '请选择有效的防护站点。');
  }
  return sites[0] as SiteId;
}

function expressionFor(site: SiteId, whitelist: string[], vpnExits: string[] = []): string {
  const hostFilter = `http.host in {${protectionSites[site].hosts.map(host => `"${host}"`).join(' ')}}`;
  const checks = [hostFilter];
  if (whitelist.length) checks.push(`not ip.src in {${whitelist.join(' ')}}`);
  const blocks = ['ip.src.country ne "TW"', `not ${phoneFilter}`, botFilter];
  if (vpnExits.length) blocks.push(`ip.src in {${vpnExits.join(' ')}}`);
  checks.push(`(${blocks.join(' or ')})`);
  return `(${checks.join(' and ')})`;
}

function managedRule(ruleset: CloudflareRuleset | null): CloudflareRule | null {
  const matches = (ruleset?.rules ?? []).filter(rule => rule.ref === ruleRef);
  if (matches.length > 1) throw new RequestError(409, 'Cloudflare 存在多条 NK 防护规则，请先检查规则列表。');
  return matches[0] ?? null;
}

function protectionFrom(site: SiteId, rule: CloudflareRule | null, action = 'rewrite'): AppliedProtection {
  if (!rule) return { settings: { enabled: false, whitelist: [], vpnEnabled: false }, vpnExits: [] };
  try {
    const whitelistClause = /\s+and\s+not\s+ip\.src\s+in\s+\{([^{}]+)\}/;
    const vpnClause = /\s+or\s+ip\.src\s+in\s+\{([^{}]+)\}/;
    const entries = rule.expression.match(whitelistClause)?.[1];
    const whitelist = entries ? normalizeWhitelist(entries.trim().split(/\s+/)) : [];
    const exits = rule.expression.match(vpnClause)?.[1];
    const vpnExits = exits ? [...new Set(exits.trim().split(/\s+/).map(normalizeAddress))] : [];
    const expression = rule.expression
      .replace(whitelistClause, ` and not ip.src in {${whitelist.join(' ')}}`)
      .replace(vpnClause, ` or ip.src in {${vpnExits.join(' ')}}`)
      .trim().replace(/\s+/g, ' ');
    const headers = rule.action_parameters?.headers;
    const marker = headers?.[redirectMarker];
    if (rule.action !== action || typeof rule.enabled !== 'boolean' || vpnExits.some(ip => ip === null) ||
        (action === 'rewrite' && (Object.keys(rule.action_parameters ?? {}).length !== 1 ||
          !headers || Object.keys(headers).length !== 1 || marker?.operation !== 'set' ||
          marker.value !== '1' || marker.expression !== undefined || Object.keys(marker).length !== 2)) ||
        expression !== expressionFor(site, whitelist, vpnExits as string[])) {
      throw new Error('Unexpected managed rule');
    }
    return {
      settings: { enabled: rule.enabled, whitelist, vpnEnabled: vpnExits.length > 0 },
      vpnExits: vpnExits as string[],
    };
  } catch {
    throw new RequestError(409, 'Cloudflare 的 NK 防护规则已在后台外修改，请核对规则后再继续。');
  }
}

function sameAddresses(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every(address => right.includes(address));
}

function sameProtection(left: AppliedProtection, right: AppliedProtection): boolean {
  return left.settings.enabled === right.settings.enabled &&
    left.settings.vpnEnabled === right.settings.vpnEnabled &&
    sameAddresses(left.settings.whitelist, right.settings.whitelist) &&
    sameAddresses(left.vpnExits, right.vpnExits);
}

async function requireAdmin(authorization: string | null) {
  if (!authorization || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(authorization)) {
    throw new RequestError(401, '请登录后台后再操作。');
  }
  const url = Deno.env.get('SUPABASE_URL');
  const apikey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !apikey) throw new RequestError(503, '管理员身份验证暂不可用。');

  const headers = { apikey, authorization };
  const user = await fetch(`${url}/auth/v1/user`, { headers, signal: AbortSignal.timeout(7000) });
  if (user.status === 401 || user.status === 403) throw new RequestError(401, '登录已过期，请重新登录。');
  if (!user.ok) throw new RequestError(502, '暂时无法验证登录身份，请稍后重试。');

  const admin = await fetch(`${url}/rest/v1/rpc/is_admin`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(7000),
  });
  if (admin.status === 401) throw new RequestError(401, '登录已过期，请重新登录。');
  if (admin.status === 403) throw new RequestError(403, '此账号没有管理落地页防护的权限。');
  if (!admin.ok) throw new RequestError(502, '暂时无法验证管理权限，请稍后重试。');
  if (await admin.json() !== true) throw new RequestError(403, '此账号没有管理落地页防护的权限。');
}

function cloudflareClient(site: SiteId) {
  const configuration = protectionSites[site];
  const zoneId = Deno.env.get(configuration.zoneEnvironment);
  const token = Deno.env.get(configuration.tokenEnvironment) ||
    (site === 'intaglios' ? Deno.env.get('NK_CLOUDFLARE_WAF_TOKEN') : undefined);
  if (!zoneId || !/^[a-f0-9]{32}$/i.test(zoneId) || !token) {
    throw new RequestError(503, '落地页防护尚未连接 Cloudflare。');
  }
  if (site !== 'ateliser' && zoneId.toLowerCase() === Deno.env.get('NK_CLOUDFLARE_ZONE_ID')?.toLowerCase()) {
    throw new RequestError(503, '新站点必须连接独立的 Cloudflare 域名区域。');
  }
  const base = `https://api.cloudflare.com/client/v4/zones/${zoneId}/rulesets`;
  const entrypoint = `/phases/${transformPhase}/entrypoint`;

  return async (path = entrypoint, method = 'GET', body?: unknown): Promise<CloudflareRuleset | null> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
    if (method === 'GET' && response.status === 404) return null;
    const envelope = await response.json();
    const validation = path.endsWith('?dry_run=true');
    if (!response.ok || envelope.success !== true ||
        !(validation && envelope.result === null) && !/^[a-f0-9]{32}$/i.test(envelope.result?.id ?? '')) {
      const errors = Array.isArray(envelope.errors)
        ? envelope.errors.map((error: { code: number; message: string }) => ({ code: error.code, message: error.message }))
        : [];
      console.warn('Cloudflare rulesets request failed', method, response.status, errors);
      if (validation) {
        throw new RequestError(400, 'Cloudflare 规则校验未通过：' + String(errors[0]?.message ?? response.status).slice(0, 800));
      }
      throw new RequestError(502, 'Cloudflare 未能完成防护操作，请稍后重试。');
    }
    return envelope.result as CloudflareRuleset;
  };
}

async function readProtection(request: Request): Promise<Partial<Protection>> {
  const text = await request.text();
  if (text.length > 4096) throw new RequestError(413, '白名单内容过长。');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RequestError(400, '防护设置格式无效。');
  }
  const hasMasterSettings = value?.enabled !== undefined || value?.whitelist !== undefined;
  const hasVpnSetting = value?.vpnEnabled !== undefined;
  if ((!hasMasterSettings && !hasVpnSetting) ||
      (hasMasterSettings && (typeof value.enabled !== 'boolean' || !Array.isArray(value.whitelist))) ||
      (hasVpnSetting && typeof value.vpnEnabled !== 'boolean')) {
    throw new RequestError(400, '防护设置格式无效。');
  }
  return {
    ...(hasMasterSettings ? { enabled: value.enabled, whitelist: normalizeWhitelist(value.whitelist) } : {}),
    ...(hasVpnSetting ? { vpnEnabled: value.vpnEnabled } : {}),
  };
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get('origin');
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });
  if (origin && !allowedOrigins.has(origin)) return reply({ message: '此来源无权访问后台设置。' }, 403);
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Headers', 'authorization, apikey, content-type, x-client-info');
  headers.set('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'GET' && request.method !== 'PUT') return reply({ message: '请求方式无效。' }, 405);

  try {
    await requireAdmin(request.headers.get('authorization'));
    const site = requestedSite(request);
    const settingsReply = (settings: Protection) => reply({ ...settings, site });
    const patch = request.method === 'PUT' ? await readProtection(request) : null;
    const validateOnly = new URL(request.url).searchParams.get('validate') === 'true';
    const cloudflare = cloudflareClient(site);
    const [entry, legacyEntry] = await Promise.all([cloudflare(), cloudflare(legacyEntrypoint)]);
    const rule = managedRule(entry);
    const legacyRule = managedRule(legacyEntry);
    const legacy = protectionFrom(site, legacyRule, 'block');
    const current = rule ? protectionFrom(site, rule) : legacy;
    if (!patch) {
      if (rule && legacyRule?.enabled && !sameProtection(current, legacy)) {
        throw new RequestError(409, '防护规则迁移尚未完成，请重试刚才的保存操作。');
      }
      return settingsReply(current.settings);
    }

    const settings = { ...current.settings, ...patch };
    const vpnExits = !settings.vpnEnabled ? [] : patch.vpnEnabled ? readVpnExits() : current.vpnExits;
    const next = { settings, vpnExits };
    if (!validateOnly && rule && !legacyRule?.enabled && sameProtection(current, next)) return settingsReply(current.settings);
    if (legacyRule?.enabled && !/^[a-f0-9]{32}$/i.test(legacyRule.id)) {
      throw new RequestError(502, '无法核对原 Cloudflare 规则 ID。');
    }
    const expression = expressionFor(site, settings.whitelist, vpnExits);
    if (expression.length > maxExpressionLength) {
      throw new RequestError(502, '防护规则超过 Cloudflare 长度限制，请检查拦截名单。');
    }

    const definition = {
      ref: ruleRef,
      description: ruleDescription,
      expression,
      action: 'rewrite',
      action_parameters: {
        headers: { [redirectMarker]: { operation: 'set', value: '1' } },
      },
      enabled: settings.enabled,
    };
    if (rule && !/^[a-f0-9]{32}$/i.test(rule.id)) throw new RequestError(502, '无法核对 Cloudflare 规则 ID。');
    const path = !entry ? '' : !rule ? `/${entry.id}/rules` : `/${entry.id}/rules/${rule.id}`;
    const method = rule ? 'PATCH' : 'POST';
    const body = !entry
      ? { name: 'NK request header transforms', kind: 'zone', phase: transformPhase, rules: [definition] }
      : definition;
    const legacyPath = legacyRule?.enabled ? `/${legacyEntry!.id}/rules/${legacyRule.id}` : null;
    const legacyDefinition = legacyRule?.enabled ? {
      ref: ruleRef,
      description: ruleDescription,
      expression: legacyRule.expression,
      action: 'block',
      enabled: false,
    } : null;
    await cloudflare(path + '?dry_run=true', method, body);
    if (legacyPath) await cloudflare(legacyPath + '?dry_run=true', 'PATCH', legacyDefinition);
    if (validateOnly) return reply({ valid: true, site });
    await cloudflare(path, method, body);
    const saved = managedRule(await cloudflare());
    const effective = protectionFrom(site, saved);
    if (!saved || !sameProtection(effective, next)) {
      throw new RequestError(502, 'Cloudflare 尚未确认防护设置，请刷新后核对。');
    }
    if (legacyRule?.enabled) {
      const latestLegacy = managedRule(await cloudflare(legacyEntrypoint));
      if (!latestLegacy || latestLegacy.id !== legacyRule.id ||
          !sameProtection(protectionFrom(site, latestLegacy, 'block'), legacy)) {
        throw new RequestError(409, '原防护规则在迁移期间发生变更，请刷新后重试。');
      }
      await cloudflare(legacyPath!, 'PATCH', legacyDefinition);
      const retired = managedRule(await cloudflare(legacyEntrypoint));
      if (!retired || retired.enabled || retired.id !== legacyRule.id) {
        throw new RequestError(502, '跳转规则已保存，原拦截规则尚未停用，请重试保存。');
      }
      protectionFrom(site, retired, 'block');
    }
    return settingsReply(effective.settings);
  } catch (error) {
    if (error instanceof RequestError) return reply({ message: error.message }, error.status);
    console.warn('NK protection request failed', error instanceof Error ? error.name : 'unknown');
    return reply({ message: '暂时无法连接防护服务，请稍后重试。' }, 502);
  }
});
