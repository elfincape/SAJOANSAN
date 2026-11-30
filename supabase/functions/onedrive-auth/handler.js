import { handleCharter } from './charter.js';
import { handleOperations } from './operations.js';
import { handleBackups } from './backups.js';
import { handlePrivateMail } from './private-mail.js';
import { mailAiConfiguration } from '../_shared/luna.js';
import { handleApiManagement } from '../_shared/ai-providers.js';
import { readVehicleYear, registrationYearBody, validVehicleYear } from './driver-registration-year.js';
import { callLuna as callRegistrationModel } from '../_shared/luna.js';
import { APPROVED_MAIL_TARGET } from './private-mail-policy.js';
import { authorizeMailWork } from './private-mail-worker-auth.js';
import { makeDocumentCatalog, makeLegacyDocumentCatalog } from './erp-document-catalog.js';
import {
  startNotesAuth,
  completeNotesAuth,
  refreshNotesConnection,
} from './private-mail-notes-auth.js';
export const FOLDER_KINDS = [
  'food_transport',
  'livestock_transport',
  'freight_license',
  'vehicle_registration',
  'identity',
  'health_certificate',
];
export const LABELS = {
  food_transport: '식품운반업_앞',
  food_transport_back: '식품운반업_뒤',
  livestock_transport: '축산물운반업_앞',
  livestock_transport_back: '축산물운반업_뒤',
  freight_license: '화물운송사자격증',
  vehicle_registration: '차량등록증',
  identity: '신분증',
  health_certificate: '보건증',
};
export const KINDS = Object.keys(LABELS);
export const folderKind = (kind) =>
  kind.endsWith('_back') ? kind.slice(0, -5) : kind;
export function filePart(value, fallback) {
  return (
    Array.from(
      String(value || fallback)
        .normalize('NFC')
        .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/g, ''),
    )
      .slice(0, 45)
      .join('') || fallback
  );
}
export function documentFilename(
  { center, plates, name, company },
  kind,
  extension,
  { includeCompany = true } = {},
) {
  center =
    {
      '001': '안산',
      '002': '평택',
      사조안산센터: '안산',
      사조평택센터: '평택',
    }[center] || center;
  return (
    [
      filePart(center, '센터미지정'),
      filePart(plates, '차량미지정'),
      filePart(name, '기사미지정'),
      ...(includeCompany ? [filePart(company, '운수사미지정')] : []),
      kind === 'permit_pdf' ? '인허가취합' : LABELS[kind],
    ].join('_') +
    '.' +
    extension
  );
}
export function companyDocumentFilename(
  { center, company },
  kind,
  extension,
  pageNumber = 0,
) {
  center =
    {
      '001': '안산',
      '002': '평택',
      사조안산센터: '안산',
      사조평택센터: '평택',
    }[center] || center;
  const label =
    LABELS[kind] + (kind.endsWith('_back') ? String(pageNumber + 1) : '');
  return (
    [
      filePart(center, '센터미지정'),
      filePart(company, '운수사미지정'),
      label,
    ].join('_') +
    '.' +
    extension
  );
}
const SITE = 'https://sajoansan.vercel.app';
const CLIENT_ID = '56899a37-25c3-43e2-b006-6e001d538185';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const TOKEN = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const LIMIT = 10 * 1024 * 1024;
const enc = encodeURIComponent;
export function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
export function validDate(s) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(s || '') &&
    !isNaN(Date.parse(s + 'T00:00:00Z')) &&
    new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s
  );
}
export function imageType(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return ['image/jpeg', 'jpg'];
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v))
    return ['image/png', 'png'];
  if (
    new TextDecoder().decode(bytes.slice(0, 4)) === 'RIFF' &&
    new TextDecoder().decode(bytes.slice(8, 12)) === 'WEBP'
  )
    return ['image/webp', 'webp'];
  throw fail('JPG, PNG, WEBP 사진만 업로드할 수 있습니다.');
}
export function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}
export async function hash(value) {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        typeof value === 'string' ? new TextEncoder().encode(value) : value,
      ),
    ),
  );
}
export function shareToken(url) {
  const u = new URL(url);
  if (
    u.protocol !== 'https:' ||
    !['1drv.ms', 'onedrive.live.com'].includes(u.hostname)
  )
    throw fail('저장 폴더 설정이 올바르지 않습니다.', 503);
  return 'u!' + base64url(new TextEncoder().encode(url));
}
export function makeHandler(
  env,
  fetcher = fetch,
  buildPdf = null,
  buildBackup = null,
) {
  const root = env.SUPABASE_URL,
    service = env.SUPABASE_SERVICE_ROLE_KEY,
    anon = env.SUPABASE_ANON_KEY;
  const redirect = root + '/functions/v1/onedrive-auth/callback';
  const cors = {
    'Access-Control-Allow-Origin': SITE,
    'Access-Control-Allow-Headers':
      'authorization,apikey,content-type,x-client-info',
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });
  const key = () =>
    crypto.subtle
      .digest(
        'SHA-256',
        new TextEncoder().encode(service + ':onedrive-tokens:v1'),
      )
      .then((k) =>
        crypto.subtle.importKey('raw', k, 'AES-GCM', false, [
          'encrypt',
          'decrypt',
        ]),
      );
  async function seal(value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      await key(),
      new TextEncoder().encode(JSON.stringify(value)),
    );
    return base64url(iv) + '.' + base64url(new Uint8Array(bytes));
  }
  async function open(value) {
    const decode = (s) =>
      Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
        c.charCodeAt(0),
      );
    const [iv, data] = value.split('.');
    return JSON.parse(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: decode(iv) },
          await key(),
          decode(data),
        ),
      ),
    );
  }
  async function db(
    path,
    { method = 'GET', body, token = service, prefer } = {},
  ) {
    const response = await fetcher(root + '/rest/v1/' + path, {
      method,
      headers: {
        apikey: token === service ? service : anon,
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...(prefer ? { Prefer: prefer } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      if (path === 'rpc/private_mail_publish')
        console.warn(
          JSON.stringify({
            event: 'PRIVATE_MAIL_PUBLISH_REJECTED',
            httpStatus: response.status,
            databaseCode:
              typeof detail.code === 'string' &&
              /^(?:[0-9A-Z]{5}|PGRST[0-9]{3})$/.test(detail.code)
                ? detail.code
                : 'unknown',
          }),
        );
      if (
        detail.code === 'P0001' &&
        [
          'FILTER_REPORT_CONFIRM_REQUIRED',
          'MAIL_RULE_INVALID',
          'MAIL_RULE_LIMIT',
          'ITEM_REF',
          'FILTER_MATCH_INVALID',
          'AI_CONFIG_CHANGED',
          'AI_CONFIG_INVALID',
          'AI_SETTINGS_NOT_READY',
        ].includes(detail.message)
      )
        throw fail(detail.message, 409);
      throw fail(
        '데이터베이스 처리에 실패했습니다. 설정 또는 접근 권한을 확인해 주세요.',
        502,
      );
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }
  async function caller(req, admin = false, reader = false) {
    const token = req.headers
      .get('authorization')
      ?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) throw fail('로그인이 필요합니다.', 401);
    const res = await fetcher(root + '/auth/v1/user', {
      headers: { apikey: anon, Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw fail('다시 로그인해 주세요.', 401);
    const user = await res.json();
    const p = (
      await db('user_profiles?select=id,role,active&id=eq.' + enc(user.id), {
        token,
      })
    )[0];
    if (
      !p?.active ||
      !(
        admin
          ? ['admin']
          : reader
            ? ['admin', 'editor', 'viewer']
            : ['admin', 'editor']
      ).includes(p.role)
    )
      throw fail('권한이 없습니다.', 403);
    return { id: user.id, token, role: p.role };
  }
  async function driver(user, id) {
    if (!/^[0-9a-f-]{36}$/i.test(id || '')) throw fail('기사를 선택해 주세요.');
    if (user.erpDocuments) return user.erpDocuments.subject(user, 'driver', id);
    const row = (
      await db(
        'drivers?select=id,name,company_id,center_code,health_certificate_expires_on&id=eq.' +
          enc(id),
        { token: user.token },
      )
    )[0];
    if (!row) throw fail('해당 기사에 접근할 수 없습니다.', 403);
    return row;
  }
  async function company(user, id) {
    if (!/^[0-9a-f-]{36}$/i.test(id || ''))
      throw fail('운수사를 선택해 주세요.');
    if (user.erpDocuments) return user.erpDocuments.subject(user, 'company', id);
    const row = (
      await db('companies?select=id,name,center_code&id=eq.' + enc(id), {
        token: user.token,
      })
    )[0];
    if (!row) throw fail('해당 운수사에 접근할 수 없습니다.', 403);
    return row;
  }
  const documentCatalog = env.LEGACY_COMMON_CATALOG === 'true' ? makeLegacyDocumentCatalog(db, fail) : makeDocumentCatalog(
    env.ERP_DOCUMENT_CATALOG_URL || 'https://211.233.219.199:8443/', fetcher, fail,
  );
  async function erpDocumentMode() {
    return (await db('onedrive_settings?select=erp_document_catalog_enabled&id=eq.true'))[0]
      ?.erp_document_catalog_enabled === true;
  }
  const documentToken = user => user.erpDocuments ? service : user.token;
  async function finishExpiry(user, id, request, confirmedRevision) {
    const journal = (await db('onedrive_uploads?select=*&request_id=eq.' + enc(request)))[0];
    if (!journal || journal.user_id !== user.id || journal.subject_driver_id !== id ||
        journal.kind !== 'health_certificate' || journal.status !== 'committed' || !journal.document_expiry)
      throw fail('재시도할 보건증 저장을 확인할 수 없습니다.', 404);
    if (journal.expiry_erp_saved) return { saved: true, expiry: { state: 'saved' } };
    const active = await db('driver_documents?select=id&subject_driver_id=eq.' + enc(id)
      + '&document_type=eq.health_certificate&request_id=eq.' + enc(request));
    if (!active.length) return { saved: true, expiry: { state: 'superseded' } };
    try {
      let result = await user.erpDocuments.saveHealth(user, journal);
      if (result.state === 'conflict' && confirmedRevision === result.currentRevision) {
        // Only an explicitly confirmed, current revision may replace the original.
        journal.expiry_expected_revision = confirmedRevision;
        await db('onedrive_uploads?request_id=eq.' + enc(request), {
          method: 'PATCH', body: { expiry_expected_revision: confirmedRevision },
        });
        result = await user.erpDocuments.saveHealth(user, journal);
      }
      if (result.state === 'saved')
        await db('onedrive_uploads?request_id=eq.' + enc(request), {
          method: 'PATCH', body: { expiry_erp_saved: true },
        });
      return { saved: true, expiry: { ...result, requestId: request } };
    } catch {
      return { saved: true, expiry: { state: 'pending', requestId: request } };
    }
  }
  async function expiryAfterDocumentCommit(user, id, request) {
    try {
      return await finishExpiry(user, id, request);
    } catch {
      return { saved: true, expiry: { state: 'pending', requestId: request } };
    }
  }
  async function naming(user, d, companyOverride) {
    const { erpDocuments } = user;
    const centerFilter = '&center_code=eq.' + enc(d.center_code);
    const companyId =
      companyOverride === undefined ? d.company_id : companyOverride;
    const [centers, companies, routes] = await Promise.all([
      db('centers?select=name&code=eq.' + enc(d.center_code), {
        token: user.token,
      }),
      companyId
        ? erpDocuments ? company(user, companyId).then(row => row.center_code === d.center_code ? [row] : [])
        : db('companies?select=name&id=eq.' + enc(companyId) + centerFilter, {
            token: user.token,
          })
        : [],
      erpDocuments ? erpDocuments.list(user, 'route', d.center_code).then(rows => rows.filter(r =>
        r.active && (r.primary_driver_id === d.id || r.secondary_driver_id === d.id)))
      : db(
        'routes?select=primary_driver_id,secondary_driver_id,primary_vehicle_id,secondary_vehicle_id&active=eq.true' +
          centerFilter +
          '&or=(primary_driver_id.eq.' +
          enc(d.id) +
          ',secondary_driver_id.eq.' +
          enc(d.id) +
          ')',
        { token: user.token },
      ),
    ]);
    if (companyId && !companies.length)
      throw fail('선택한 운수사가 기사 센터에 속하지 않습니다.');
    const ids = [
      ...new Set(
        routes
          .flatMap((r) => [
            r.primary_driver_id === d.id ? r.primary_vehicle_id : null,
            r.secondary_driver_id === d.id ? r.secondary_vehicle_id : null,
          ])
          .filter(Boolean),
      ),
    ];
    const vehicles = ids.length
      ? erpDocuments ? (await erpDocuments.list(user, 'vehicle', d.center_code))
        .filter(row => ids.includes(row.id)).map(row => ({ plate_number: row.plate }))
      : await db(
          'vehicles?select=plate_number&id=in.(' +
            ids.map(enc).join(',') +
            ')' +
            centerFilter,
          { token: user.token },
        )
      : [];
    return {
      center:
        { '001': '안산', '002': '평택' }[d.center_code] ||
        centers[0]?.name ||
        d.center_code,
      company: companies[0]?.name,
      name: d.name,
      plates: [...new Set(vehicles.map((v) => v.plate_number).filter(Boolean))]
        .sort()
        .join('+'),
    };
  }
  async function settings() {
    const s = (await db('onedrive_settings?select=*&id=eq.true'))[0];
    if (!s || !FOLDER_KINDS.every((k) => s.folders[k]))
      throw fail('저장 폴더 설정이 필요합니다.', 503);
    return s;
  }
  async function dailyAiConfiguration() {
    const row = (await db('onedrive_settings?select=*&id=eq.true'))[0];
    return mailAiConfiguration(env, row?.ai_defaults ?? {});
  }
  async function grant(body) {
    if (env.ONEDRIVE_CLIENT_ID !== CLIENT_ID || !env.ONEDRIVE_CLIENT_SECRET)
      throw fail('OneDrive 앱 설정을 확인해 주세요.', 503);
    const res = await fetcher(TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: env.ONEDRIVE_CLIENT_SECRET,
        redirect_uri: redirect,
        ...body,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      const oauthCode = [
        'invalid_grant',
        'invalid_client',
        'unauthorized_client',
        'invalid_scope',
        'interaction_required',
        'consent_required',
        'temporarily_unavailable',
      ].includes(detail.error)
        ? detail.error
        : 'unknown';
      console.warn('MICROSOFT_TOKEN_FAILURE', {
        httpStatus: res.status,
        oauthCode,
        grantType:
          body.grant_type === 'refresh_token'
            ? 'refresh_token'
            : 'authorization_code',
      });
      throw Object.assign(
        fail('OneDrive 인증에 실패했습니다. 관리자가 다시 연결해 주세요.', 409),
        { oauthCode },
      );
    }
    return await res.json();
  }
  async function graph(path, access, options = {}) {
    const timeout = Number.isFinite(options.timeoutMs)
      ? Math.min(120000, Math.max(1000, options.timeoutMs))
      : 30000;
    const res = await fetcher(GRAPH + path, {
      ...options,
      headers: { Authorization: 'Bearer ' + access, ...options.headers },
      signal: options.signal
        ? AbortSignal.any([AbortSignal.timeout(timeout), options.signal])
        : AbortSignal.timeout(timeout),
    });
    if (!res.ok) {
      if (res.status === 404 && options.allowMissing) return null;
      if (res.status === 429)
        throw fail(
          'OneDrive 요청이 많습니다. 잠시 후 다시 시도해 주세요.',
          429,
        );
      const detail = await res.json().catch(() => ({})),
        code = detail.error?.code;
      const diagnostic =
        typeof code === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(code)
          ? ' · ' + code
          : '';
      const classifications = [
        [/name.*(path|body).*match/i, '경로와 파일명 불일치'],
        [/description/i, '설명 속성 거부'],
        [/fileSize/i, '파일 크기 속성 거부'],
        [
          /(property|parameter).*(invalid|unsupported|not supported)/i,
          '지원되지 않는 요청 속성',
        ],
      ];
      const reason = classifications.find(([pattern]) =>
        pattern.test(detail.error?.message ?? ''),
      )?.[1];
      if (path.startsWith('/me/onenote/'))
        console.warn('ONENOTE_GRAPH_FAILURE', {
          status: res.status,
          code:
            typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code)
              ? code
              : 'other',
          method: options.method ?? 'GET',
          fields: [
            'content',
            'target',
            'action',
            'empty',
            'json',
            'multipart',
            'element',
            'id',
          ].filter((word) =>
            new RegExp('\\b' + word + '\\b', 'i').test(
              detail.error?.message ?? '',
            ),
          ),
        });
      if (path.endsWith(':/createUploadSession'))
        console.warn(
          JSON.stringify({
            event: 'ONEDRIVE_UPLOAD_SESSION_FAILURE',
            status: res.status,
            providerCode: [
              'invalidRequest',
              'accessDenied',
              'invalidAuthenticationToken',
              'itemNotFound',
              'nameAlreadyExists',
              'notSupported',
              'quotaLimitReached',
              'generalException',
              'serviceNotAvailable',
            ].includes(code)
              ? code
              : 'other',
            classification: reason ?? 'other',
          }),
        );
      throw Object.assign(
        fail(
          'OneDrive 처리 실패 (HTTP ' +
            res.status +
            diagnostic +
            (reason ? ' · ' + reason : '') +
            '). 연결과 폴더 권한을 확인해 주세요.',
          502,
        ),
        { providerStatus: res.status },
      );
    }
    return res;
  }
  async function withLock(action) {
    const holder = crypto.randomUUID();
    if (
      !(await db('rpc/onedrive_acquire', {
        method: 'POST',
        body: { p_holder: holder },
      }))
    )
      throw Object.assign(
        fail('다른 서류를 처리 중입니다. 잠시 후 다시 시도해 주세요.', 409),
        { code: 'ONEDRIVE_CONNECTION_BUSY' },
      );
    try {
      return await action(holder);
    } finally {
      await db('onedrive_locks?name=eq.connection&holder=eq.' + holder, {
        method: 'DELETE',
      }).catch(() => {});
    }
  }
  async function connected() {
    const row = (await db('onedrive_connection?select=*&id=eq.true'))[0];
    if (!row) throw fail('관리자가 OneDrive를 먼저 연결해 주세요.', 409);
    const data = await open(row.encrypted_tokens);
    if (data.expiresAt < Date.now() + 60000) {
      const fresh = await grant({
        grant_type: 'refresh_token',
        refresh_token: data.refreshToken,
        scope: 'offline_access Files.ReadWrite',
      });
      data.accessToken = fresh.access_token;
      data.refreshToken = fresh.refresh_token || data.refreshToken;
      data.expiresAt = Date.now() + fresh.expires_in * 1000;
      await db('onedrive_connection?id=eq.true', {
        method: 'PATCH',
        body: {
          encrypted_tokens: await seal(data),
          updated_at: new Date().toISOString(),
        },
      });
    }
    return data;
  }
  async function connectedNotes() {
    const row = (await db('onedrive_connection?select=*&id=eq.true'))[0];
    if (!row?.encrypted_notes_tokens)
      return { ...(await connected()), notesGranted: false };
    const data = await open(row.encrypted_notes_tokens);
    return refreshNotesConnection(data, {
      grant,
      fail,
      save: async (value) => {
        await db('onedrive_connection?id=eq.true', {
          method: 'PATCH',
          body: {
            encrypted_notes_tokens: await seal(value),
            updated_at: new Date().toISOString(),
          },
        });
      },
    });
  }
  async function callback(url) {
    const state = url.searchParams.get('state');
    if (!state || state.length > 128)
      throw fail('인증 요청이 유효하지 않습니다.');
    const stateHash = await hash(state);
    const pending = (
      await db(
        'onedrive_oauth?state_hash=eq.' +
          enc(stateHash) +
          '&stage=eq.started&expires_at=gt.' +
          enc(new Date().toISOString()),
        {
          method: 'PATCH',
          body: { stage: 'exchanging' },
          prefer: 'return=representation',
        },
      )
    )[0];
    if (!pending || url.searchParams.has('error'))
      throw fail(
        '로그인이 취소되었거나 만료되었습니다. 기사관리에서 다시 연결해 주세요.',
      );
    const { verifier, returnPath, purpose } = await open(
      pending.encrypted_data,
    );
    if ((purpose === 'mail-briefing') !== (pending.purpose === 'mail-briefing'))
      throw fail('인증 목적이 일치하지 않습니다.', 409);
    const code = url.searchParams.get('code');
    if (!code) throw fail('인증 코드가 없습니다.');
    const tokens = await grant({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    });
    if (purpose === 'mail-briefing') {
      if (pending.user_id !== APPROVED_MAIL_TARGET.owner_id)
        throw fail('권한이 없습니다.', 403);
      await completeNotesAuth(tokens, stateHash, { graph, db, seal, fail });
      const target = new URL('/portal/?view=mail', SITE);
      target.searchParams.set('onedrive_state', state);
      return Response.redirect(target.href, 303);
    }
    const config = await settings();
    const drive = await (await graph('/me/drive', tokens.access_token)).json();
    if (
      String(drive.id).toLowerCase() !== config.expected_drive_id.toLowerCase()
    )
      throw fail('지정한 OneDrive 소유자 계정으로 로그인해 주세요.', 403);
    const folders = {};
    await Promise.all(
      FOLDER_KINDS.map(async (kind) => {
        const item = await (
          await graph(
            '/shares/' + enc(shareToken(config.folders[kind])) + '/driveItem',
            tokens.access_token,
          )
        ).json();
        if (
          !item.folder ||
          String(item.parentReference?.driveId).toLowerCase() !==
            String(drive.id).toLowerCase()
        )
          throw fail('지정 폴더를 확인할 수 없습니다.', 403);
        folders[kind] = {
          driveId: item.parentReference.driveId,
          folderId: item.id,
        };
      }),
    );
    if (!tokens.refresh_token)
      throw fail('오프라인 접근 동의가 필요합니다.', 409);
    const payload = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      folders,
    };
    await db('onedrive_oauth?state_hash=eq.' + enc(stateHash), {
      method: 'PATCH',
      body: { encrypted_data: await seal(payload), stage: 'ready' },
    });
    // No tokens in URLs. The initiating browser must still prove possession.
    const target = new URL(
      returnPath?.startsWith('/portal/') ? returnPath : '/admin/drivers.html',
      SITE,
    );
    target.searchParams.set('onedrive_state', state);
    return Response.redirect(target.href, 303);
  }
  return async (req) => {
    const url = new URL(req.url),
      requestedAction = url.pathname.split('/').filter(Boolean).at(-1);
    const companyMode = [
      'company-list',
      'company-upload',
      'company-download',
      'company-remove',
    ].includes(requestedAction);
    const action = companyMode ? requestedAction.slice(8) : requestedAction;
    const table = companyMode ? 'company_documents' : 'driver_documents';
    let erpDocuments;
    let driverOwner = 'driver_id', companyOwner = 'company_id', owner = companyMode ? companyOwner : driverOwner;
    const withDocumentLock = work => withLock(async holder => {
      if (await erpDocumentMode() !== Boolean(erpDocuments))
        throw fail('서류 원장 연결이 바뀌었습니다. 화면을 다시 불러와 주세요.', 409);
      return work(holder);
    });
    const subject = async (user, id) => {
      const row = await (companyMode ? company : driver)(user, id);
      const mode = ['list', 'download', 'status'].includes(action)
        ? 'read'
        : 'edit';
      if (
        !(await db('rpc/operations_resource_allowed', {
          method: 'POST',
          token: user.token,
          body: {
            p_resource: companyMode ? 'companies' : 'drivers',
            p_action: mode,
            p_center: row.center_code,
          },
        }))
      )
        throw fail('이 센터 자료에 접근할 권한이 없습니다.', 403);
      return row;
    };
    const permittedKinds = companyMode ? KINDS.slice(0, 4) : KINDS;
    const pageFilter = (b) =>
      b.documentId ? '&id=eq.' + enc(b.documentId) : '';
    const origin = req.headers.get('origin');
    if (origin && origin !== SITE)
      return json({ error: '허용되지 않은 출처입니다.' }, 403);
    if (req.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: cors });
    try {
      if (!root || !service || !anon)
        throw fail('서버 설정이 필요합니다.', 503);
      if (action === 'callback' && req.method === 'GET')
        return await callback(url);
      if (req.method !== 'POST')
        return json({ error: 'POST 요청이 필요합니다.' }, 405);
      if (
        ['api-admin-status', 'api-admin-default', 'api-admin-verify'].includes(
          action,
        )
      ) {
        const administrator = await caller(req, true);
        return await handleApiManagement(
          action,
          await req.json(),
          administrator,
          { db, env, fetcher, json },
        );
      }
      if (['notes-start', 'notes-finish'].includes(action)) {
        const notesUser = await caller(req, false, true);
        if (notesUser.id !== APPROVED_MAIL_TARGET.owner_id)
          throw fail('권한이 없습니다.', 403);
        if (action === 'notes-start') {
          if (
            env.ONEDRIVE_CLIENT_ID !== CLIENT_ID ||
            !env.ONEDRIVE_CLIENT_SECRET
          )
            throw fail('Microsoft 앱 설정이 필요합니다.', 503);
          return await startNotesAuth(notesUser, {
            db,
            seal,
            hash,
            json,
            clientId: CLIENT_ID,
            redirect,
            base64url,
          });
        }
        const body = await req.json();
        if (
          typeof body.state !== 'string' ||
          body.state.length > 128 ||
          typeof body.proof !== 'string' ||
          body.proof.length > 128
        )
          throw fail('인증 요청이 유효하지 않습니다.');
        return await withLock(async () => {
          const ok = await db('rpc/onedrive_finish_notes_oauth', {
            method: 'POST',
            body: {
              p_state: await hash(body.state),
              p_proof: await hash(body.proof),
              p_user: notesUser.id,
            },
          });
          if (!ok)
            throw fail('인증 요청이 만료되었거나 유효하지 않습니다.', 409);
          return json({ connected: true });
        });
      }
      if (
        [
          'private-mail-background-work',
          'private-mail-background-sync',
          'private-mail-background-file',
        ].includes(action)
      ) {
        const token = req.headers
          .get('authorization')
          ?.match(/^Bearer (.+)$/i)?.[1];
        await authorizeMailWork(action, req, {
          token,
          legacyKey: env.MAIL_COLLECTOR_KEY,
          db,
          hash,
          fail,
        });
        const owner = APPROVED_MAIL_TARGET.owner_id;
        const profile = (
          await db('user_profiles?select=id,active&id=eq.' + owner)
        )[0];
        if (!profile?.active) throw fail('OWNER_REQUIRED', 403);
        return await handlePrivateMail(
          action === 'private-mail-background-work'
            ? action
            : 'private-mail-sync',
          req,
          { id: owner },
          {
            db,
            graph,
            connected,
            connectedNotes,
            settings,
            withLock,
            json,
            fail,
            hash,
            fetcher,
            collectorMailboxId: APPROVED_MAIL_TARGET.mailbox_id,
            ownerSync: true,
            background: true,
            workerKey: env.MAIL_COLLECTOR_KEY,
            ...mailAiConfiguration(env),
            resolveAiConfiguration: dailyAiConfiguration,
          },
        );
      }
      if (action === 'private-mail-sync') {
        const token = req.headers
          .get('authorization')
          ?.match(/^Bearer (.+)$/i)?.[1];
        if (
          !env.MAIL_COLLECTOR_KEY ||
          env.MAIL_COLLECTOR_KEY.length < 32 ||
          token !== env.MAIL_COLLECTOR_KEY
        )
          throw fail('수집기 인증이 필요합니다.', 403);
        return await handlePrivateMail(
          action,
          req,
          {},
          {
            db,
            graph,
            connected,
            settings,
            withLock,
            json,
            fail,
            hash,
            fetcher,
            collectorMailboxId: env.MAIL_COLLECTOR_MAILBOX_ID,
          },
        );
      }
      if (
        ['private-mail-owner-sync', 'private-mail-owner-file'].includes(action)
      ) {
        const mailUser = await caller(req, false, true);
        if (
          env.MAIL_OWNER_SYNC_ENABLED !== 'yes' ||
          mailUser.id !== '2a828c2d-9a6f-40d4-8e13-336b591811cc' ||
          !env.MAIL_OWNER_MAILBOX_ID
        )
          throw fail('OWNER_SYNC_DISABLED', 403);
        return await handlePrivateMail('private-mail-sync', req, mailUser, {
          db,
          graph,
          connected,
          settings,
          withLock,
          json,
          fail,
          hash,
          fetcher,
          collectorMailboxId: env.MAIL_OWNER_MAILBOX_ID,
          ownerSync: true,
        });
      }
      if (action.startsWith('private-mail-')) {
        const mailUser = await caller(req, false, true);
        return await handlePrivateMail(action, req, mailUser, {
          db,
          graph,
          connected,
          connectedNotes,
          settings,
          withLock,
          json,
          fail,
          hash,
          fetcher,
          workerKey: env.MAIL_COLLECTOR_KEY,
          ...mailAiConfiguration(env),
          resolveAiConfiguration: dailyAiConfiguration,
          sealDiagnostic: seal,
          openDiagnostic: open,
        });
      }
      if (action === 'backups-scheduled') {
        const token = req.headers
          .get('authorization')
          ?.match(/^Bearer (.+)$/i)?.[1];
        if (!token) throw fail('서버 인증이 필요합니다.', 401);
        if (
          token !== service &&
          !(await db('rpc/operations_ai_scheduler_authorized', {
            method: 'POST',
            token,
            body: {},
          }))
        )
          throw fail('서버 예약 실행 권한이 필요합니다.', 403);
        return await handleBackups(
          action,
          req,
          { role: 'service_role', token },
          {
            db,
            graph,
            connected,
            settings,
            withLock,
            json,
            fail,
            hash,
            fetcher,
            buildBackup,
          },
        );
      }
      const user = await caller(
        req,
        [
          'start',
          'finish',
          'archive-config',
          'pdf-config',
          'company-config',
        ].includes(action),
        ['operations-list', 'operations-download', 'download', 'list', 'document-summary'].includes(action),
      );
      const registrationYearAction = ['driver-registration-ocr', 'driver-vehicle-year'].includes(action);
      if (['list','upload','download','remove','replace-company','compile-pdf','document-summary','retry-health-expiry','driver-registration-ocr','driver-vehicle-year'].includes(action)
          && await erpDocumentMode()) {
        erpDocuments = documentCatalog;
        driverOwner = 'subject_driver_id';
        companyOwner = 'subject_company_id';
        owner = companyMode ? companyOwner : driverOwner;
      }
      if (!erpDocuments && action === 'list' && user.role === 'viewer')
        throw fail('권한이 없습니다.', 403);
      user.erpDocuments = erpDocuments;
      const permissionResource = action.startsWith('operations-')
        ? null
        : action.startsWith('backups-')
          ? 'backups'
          : action.startsWith('charter-')
            ? 'charter'
            : companyMode
              ? 'companies'
              : action === 'replace-company'
                ? 'drivers'
                : [
                      'start',
                      'finish',
                      'archive-config',
                      'pdf-config',
                      'company-config',
                    ].includes(action)
                  ? 'connections'
                  : ['status', 'list', 'document-summary'].includes(action)
                    ? null
                    : 'drivers';
      if (
        permissionResource &&
        !(await db('rpc/operations_resource_allowed', {
          method: 'POST',
          token: user.token,
          body: {
            p_resource: permissionResource,
            p_action:
              ['download', 'list', 'status'].includes(action) ||
              action.endsWith('-list') ||
              action.endsWith('-download') ||
              action.endsWith('-status') ||
              action.endsWith('-read')
                ? 'read'
                : 'edit',
            p_center: null,
          },
        }))
      )
        throw fail('이 목록에 접근할 권한이 없습니다.', 403);
      if (registrationYearAction) {
        if (!erpDocuments) throw fail('기사 연식 저장 기능이 아직 활성화되지 않았습니다.', 503);
        const body = await registrationYearBody(req, fail);
        await subject(user, body.driverId);
        if (action === 'driver-registration-ocr') {
          await erpDocuments.requireVehicleYearEdit(user, body.driverId);
          const settings = (await db('onedrive_settings?select=ai_defaults&id=eq.true'))[0]?.ai_defaults ?? {};
          const vehicleYear = await readVehicleYear(body, { settings, env, fail, invoke: args => callRegistrationModel({ ...args, fetcher }) });
          return json({ vehicleYear });
        }
        const { vehicleYear, revision, requestId } = body;
        if ((vehicleYear !== null && !validVehicleYear(vehicleYear)) || !Number.isSafeInteger(revision) || revision < 1 ||
            typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId))
          throw fail('올바른 연식과 기사 정보 버전을 확인해 주세요.', 400);
        return json(await erpDocuments.saveVehicleYear(user, { driverId: body.driverId, vehicleYear, revision, requestId }));
      }
      if (action.startsWith('backups-'))
        return await handleBackups(action, req, user, {
          db,
          graph,
          connected,
          settings,
          withLock,
          json,
          fail,
          hash,
          fetcher,
          buildBackup,
        });
      if (['operations-settings', 'operations-config'].includes(action)) {
        if (user.role !== 'admin')
          throw fail('OneDrive 관리 권한이 필요합니다.', 403);
        const config = await settings();
        if (action === 'operations-settings')
          return json({
            folderUrl:
              config.folders.operations?.url ??
              config.folders.operations_requested?.url ??
              '',
            folderConfigured: !!config.folders.operations?.folderId,
            connected: !!(
              await db('onedrive_connection?select=id&id=eq.true')
            )[0],
          });
        const body = await req.json();
        if (typeof body.url !== 'string' || body.url.length > 2048)
          throw fail('폴더 공유 링크를 입력해 주세요.');
        return withLock(async () => {
          const connection = await connected();
          const folder = await (
            await graph(
              '/shares/' + enc(shareToken(body.url)) + '/driveItem',
              connection.accessToken,
            )
          ).json();
          const driveId = folder.parentReference?.driveId;
          if (
            !folder.folder ||
            !driveId ||
            String(driveId).toLowerCase() !==
              config.expected_drive_id.toLowerCase()
          )
            throw fail('연결한 계정의 폴더를 선택해 주세요.', 409);
          await db('onedrive_settings?id=eq.true', {
            method: 'PATCH',
            body: {
              folders: {
                ...config.folders,
                operations: { url: body.url, driveId, folderId: folder.id },
              },
            },
          });
          return json({ configured: true });
        });
      }
      if (action.startsWith('operations-'))
        return await handleOperations(action, req, user, {
          db,
          graph,
          connected,
          settings,
          withLock,
          json,
          fail,
          hash,
          filePart,
          fetcher,
        });
      if (action.startsWith('charter-'))
        return await handleCharter(action, req, user, {
          db,
          graph,
          connected,
          settings,
          withLock,
          json,
          fail,
          shareToken,
          hash,
        });
      if (action === 'start') {
        await settings();
        if (env.ONEDRIVE_CLIENT_ID !== CLIENT_ID || !env.ONEDRIVE_CLIENT_SECRET)
          throw fail('OneDrive 앱 설정이 필요합니다.', 503);
        const requestBody = await req.json().catch(() => ({})),
          returnPath =
            typeof requestBody.returnPath === 'string' &&
            requestBody.returnPath.startsWith('/portal/')
              ? requestBody.returnPath
              : '/admin/drivers.html';
        const state = base64url(crypto.getRandomValues(new Uint8Array(32))),
          proof = base64url(crypto.getRandomValues(new Uint8Array(32))),
          verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
        await db(
          'onedrive_oauth?expires_at=lt.' + enc(new Date().toISOString()),
          { method: 'DELETE' },
        );
        await db('onedrive_oauth', {
          method: 'POST',
          body: {
            state_hash: await hash(state),
            proof_hash: await hash(proof),
            user_id: user.id,
            stage: 'started',
            encrypted_data: await seal({ verifier, returnPath }),
            expires_at: new Date(Date.now() + 600000).toISOString(),
          },
        });
        const query = new URLSearchParams({
          client_id: CLIENT_ID,
          response_type: 'code',
          redirect_uri: redirect,
          response_mode: 'query',
          scope: 'offline_access Files.ReadWrite',
          state,
          code_challenge: await hash(verifier),
          code_challenge_method: 'S256',
          prompt: 'select_account',
        });
        return json({
          state,
          proof,
          authorizationUrl:
            'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?' +
            query,
        });
      }
      if (action === 'status') {
        const row = (
          await db('onedrive_connection?select=updated_at&id=eq.true')
        )[0];
        return json({
          connected: !!row,
          updatedAt: row?.updated_at || null,
          canConnect: user.role === 'admin',
        });
      }
      if (action === 'finish') {
        const b = await req.json();
        if (
          typeof b.state !== 'string' ||
          typeof b.proof !== 'string' ||
          b.state.length > 128 ||
          b.proof.length > 128
        )
          throw fail('인증 정보가 없습니다.');
        return await withLock(async () => {
          const ok = await db('rpc/onedrive_finish_oauth', {
            method: 'POST',
            body: {
              p_state: await hash(b.state),
              p_proof: await hash(b.proof),
              p_user: user.id,
            },
          });
          if (!ok)
            throw fail(
              '연결 요청이 만료되었거나 다른 브라우저입니다. 다시 연결해 주세요.',
              409,
            );
          return json({ connected: true });
        });
      }
      if (action === 'document-summary' && erpDocuments) {
        const { center } = await req.json();
        if (!(await db('rpc/operations_resource_allowed', {
          method: 'POST', token: user.token,
          body: { p_resource: 'drivers', p_action: 'read', p_center: center },
        }))) throw fail('기사 서류 목록에 접근할 수 없습니다.', 403);
        const drivers = await erpDocuments.list(user, 'driver', center);
        const documents = [];
        for (let offset = 0; offset < drivers.length; offset += 20) {
          const ids = drivers.slice(offset, offset + 20).map(driver => enc(driver.id));
          documents.push(...await db('driver_documents?select=id,driver_id:subject_driver_id,document_type'
            + '&subject_driver_id=in.(' + ids.join(',') + ')'));
        }
        return json({ documents });
      }
      if (action === 'list') {
        const b = await req.json();
        await subject(user, b.driverId);
        const data = await db(
          table +
            '?select=id,document_type,page_number,file_name,uploaded_at,mime_type,size_bytes,request_id' +
            (erpDocuments && !companyMode ? ',document_expiry' : '') + '&' +
            owner +
            '=eq.' +
            enc(b.driverId) +
            '&order=document_type.asc,page_number.asc',
          { token: documentToken(user) },
        );
        if (erpDocuments && !companyMode) {
          const health = data.find(row => row.document_type === 'health_certificate' && row.request_id);
          if (health) {
            const pending = await db('onedrive_uploads?select=request_id&status=eq.committed'
              + '&expiry_erp_saved=eq.false&document_expiry=not.is.null'
              + '&request_id=eq.' + enc(health.request_id) + '&user_id=eq.' + enc(user.id)
              + '&subject_driver_id=eq.' + enc(b.driverId));
            health.expiry_pending = pending.length > 0;
          }
        }
        return json({ documents: data });
      }
      if (
        action === 'archive-config' ||
        action === 'pdf-config' ||
        action === 'company-config'
      ) {
        const b = await req.json();
        if (typeof b.url !== 'string' || b.url.length > 2048)
          throw fail('보관 폴더 공유 링크를 입력해 주세요.');
        return await withLock(async () => {
          const config = await settings(),
            connection = await connected();
          const folder = await (
            await graph(
              '/shares/' + enc(shareToken(b.url)) + '/driveItem',
              connection.accessToken,
            )
          ).json();
          const driveId = folder.parentReference?.driveId;
          if (
            !folder.folder ||
            !driveId ||
            String(driveId).toLowerCase() !==
              config.expected_drive_id.toLowerCase()
          )
            throw fail('연결된 OneDrive 계정의 폴더를 선택해 주세요.', 409);
          if (
            [
              ...Object.values(connection.folders),
              ...['delete_archive', 'permit_pdf', 'company_permits']
                .filter(
                  (k) =>
                    k !==
                    (action === 'company-config'
                      ? 'company_permits'
                      : action === 'pdf-config'
                        ? 'permit_pdf'
                        : 'delete_archive'),
                )
                .map((k) => config.folders[k])
                .filter(Boolean),
            ].some((f) => f.folderId === folder.id)
          )
            throw fail('서류 저장 폴더와 다른 보관 폴더를 선택해 주세요.');
          await db('onedrive_settings?id=eq.true', {
            method: 'PATCH',
            body: {
              folders: {
                ...config.folders,
                [action === 'company-config'
                  ? 'company_permits'
                  : action === 'pdf-config'
                    ? 'permit_pdf'
                    : 'delete_archive']: { driveId, folderId: folder.id },
              },
            },
          });
          return json({ configured: true });
        });
      }
      if (action === 'replace-company') {
        const b = await req.json(),
          d = await subject(user, b.driverId);
        if (!['food_transport', 'livestock_transport'].includes(b.kind))
          throw fail('대체할 서류 종류가 올바르지 않습니다.');
        if (!d.company_id)
          throw fail('기사 기본 정보에 운수사를 먼저 저장해 주세요.');
        const linkedCompany = await company(user, d.company_id);
        if (erpDocuments && (linkedCompany.center_code !== d.center_code ||
            !(await db('rpc/operations_resource_allowed', {
              method: 'POST', token: user.token,
              body: { p_resource: 'companies', p_action: 'read', p_center: linkedCompany.center_code },
            })))) throw fail('운수사 서류에 접근할 수 없습니다.', 403);
        return await withDocumentLock(async (holder) => {
          const source = await db(
            'company_documents?select=*&' + companyOwner + '=eq.' +
              enc(d.company_id) +
              '&document_type=in.(' +
              b.kind +
              ',' +
              b.kind +
              '_back)&order=document_type.asc,page_number.asc',
            { token: documentToken(user) },
          );
          if (!source.length)
            throw fail('해당 운수사에 등록된 사진이 없습니다.', 404);
          const connection = await connected(),
            folder = connection.folders[b.kind],
            names = await naming(user, d);
          const pages = [];
          let backNumber = 0;
          for (const doc of source) {
            await db('onedrive_locks?name=eq.connection&holder=eq.' + holder, {
              method: 'PATCH',
              body: { expires_at: new Date(Date.now() + 180000).toISOString() },
            });
            const request = crypto.randomUUID();
            const res = await graph(
              '/drives/' +
                enc(doc.drive_id) +
                '/items/' +
                enc(doc.item_id) +
                '/content',
              connection.accessToken,
            );
            const bytes = new Uint8Array(await res.arrayBuffer()),
              [mime, ext] = imageType(bytes);
            if (
              bytes.length > LIMIT ||
              bytes.length !== doc.size_bytes ||
              mime !== doc.mime_type
            )
              throw fail('운수사 사진의 형식 또는 용량이 변경되었습니다.', 409);
            const filename = documentFilename(
              names,
              doc.document_type,
              ext,
            ).replace(
              '.' + ext,
              (doc.document_type.endsWith('_back')
                ? String(++backNumber)
                : '') +
                '.' +
                ext,
            );
            const targetPath =
              '/drives/' +
              enc(folder.driveId) +
              '/items/' +
              enc(folder.folderId) +
              ':/' +
              enc(filename);
            const found = await graph(targetPath, connection.accessToken, {
              allowMissing: true,
            });
            if (found) {
              const existing = await found.json();
              const owners = await db(
                'driver_documents?select=' + driverOwner + ',document_type&drive_id=eq.' +
                  enc(folder.driveId) +
                  '&item_id=eq.' +
                  enc(existing.id),
              );
              const staged = await db(
                'onedrive_uploads?select=' + driverOwner + ',kind&drive_id=eq.' +
                  enc(folder.driveId) +
                  '&item_id=eq.' +
                  enc(existing.id),
              );
              if (
                (!owners.length &&
                  !staged.some(
                    (row) =>
                      row[driverOwner] === d.id && row.kind === doc.document_type,
                  )) ||
                owners.some(
                  (row) =>
                    row[driverOwner] !== d.id ||
                    row.document_type !== doc.document_type,
                )
              )
                throw fail(
                  '같은 이름의 다른 파일이 있습니다. 파일명을 확인해 주세요.',
                  409,
                );
              // Keep the old item and its bytes readable until every replacement is committed.
              const backup =
                filename.slice(0, -ext.length - 1) +
                '_이전_' +
                Date.now() +
                '.' +
                ext;
              await graph(
                '/drives/' + enc(folder.driveId) + '/items/' + enc(existing.id),
                connection.accessToken,
                {
                  method: 'PATCH',
                  headers: {
                    'Content-Type': 'application/json',
                    ...(existing.eTag ? { 'If-Match': existing.eTag } : {}),
                  },
                  body: JSON.stringify({
                    name: backup,
                    '@microsoft.graph.conflictBehavior': 'fail',
                  }),
                },
              );
            }
            await db('onedrive_uploads', {
              method: 'POST',
              body: {
                request_id: request,
                user_id: user.id,
                [erpDocuments ? 'erp_driver_id' : 'driver_id']: d.id,
                kind: doc.document_type,
                drive_id: folder.driveId,
                folder_id: folder.folderId,
                file_name: filename,
                ...(erpDocuments ? { page_number: doc.page_number } : {}),
              },
            });
            const item = await (
              await graph(
                '/drives/' +
                  enc(folder.driveId) +
                  '/items/' +
                  enc(folder.folderId) +
                  ':/' +
                  enc(filename) +
                  ':/content',
                connection.accessToken,
                {
                  method: 'PUT',
                  headers: { 'Content-Type': mime },
                  body: bytes,
                },
              )
            ).json();
            await db('onedrive_uploads?request_id=eq.' + request, {
              method: 'PATCH',
              body: { item_id: item.id },
            });
            if (item.size !== bytes.length)
              throw fail('사진 복사 결과를 확인하지 못했습니다.', 502);
            pages.push({
              document_type: doc.document_type,
              page_number: doc.page_number,
              drive_id: folder.driveId,
              item_id: item.id,
              file_name: filename,
              mime_type: mime,
              size_bytes: bytes.length,
              request_id: request,
            });
          }
          const latest = await subject(user, d.id);
          await company(user, d.company_id);
          if (latest.company_id !== d.company_id)
            throw fail(
              '기사 운수사가 변경되었습니다. 다시 시도해 주세요.',
              409,
            );
          await db(erpDocuments ? 'rpc/onedrive_replace_erp_company_documents' : 'rpc/onedrive_replace_company_documents', {
            method: 'POST',
            body: {
              p_user: user.id,
              p_driver: d.id,
              p_company: d.company_id,
              p_kind: b.kind,
              p_pages: pages,
              p_holder: holder,
            },
          });
          return json({ saved: true, count: pages.length });
        });
      }
      if (action === 'compile-pdf') {
        if (!buildPdf) throw fail('PDF 서버가 준비되지 않았습니다.', 503);
        if (Number(req.headers.get('content-length')) > 32 * 1024 * 1024)
          throw fail('취합할 사진 용량이 너무 큽니다.', 413);
        const form = await req.formData(),
          id = String(form.get('driverId') || '');
        const d = await (erpDocuments ? subject(user, id) : driver(user, id));
        const includeCompany = form.get('includeCompany') !== 'false';
        let versions;
        try {
          versions = JSON.parse(String(form.get('versions') || ''));
        } catch {
          throw fail('사진 목록을 다시 불러와 주세요.');
        }
        if (
          !versions ||
          Array.isArray(versions) ||
          !Object.keys(versions).length ||
          !Object.entries(versions).every(
            ([k, v]) =>
              (KINDS.includes(k) || /^[0-9a-f-]{36}$/i.test(k)) &&
              typeof v === 'string' &&
              v,
          )
        )
          throw fail('저장된 서류 사진을 선택해 주세요.');
        const snapshot = await db(
          'driver_documents?select=id,document_type,page_number,request_id,uploaded_at&' + driverOwner + '=eq.' +
            enc(id) +
            '&order=page_number.asc',
          { token: documentToken(user) },
        );
        const keyFor = (row) =>
          Object.hasOwn(versions, row.id) ? row.id : row.document_type;
        const matches = (docs) =>
          docs.length === Object.keys(versions).length &&
          new Set(docs.map(keyFor)).size === docs.length &&
          docs.every(
            (r) => (r.request_id || r.uploaded_at) === versions[keyFor(r)],
          );
        if (!matches(snapshot))
          throw fail(
            '취합 중 서류가 변경되었습니다. 다시 PDF 저장을 눌러 주세요.',
            409,
          );
        const ordered = snapshot.toSorted(
          (a, b) =>
            KINDS.indexOf(a.document_type) - KINDS.indexOf(b.document_type) ||
            (a.page_number || 0) - (b.page_number || 0),
        );
        const images = [];
        let total = 0;
        for (const row of ordered) {
          const file = form.get(keyFor(row));
          if (
            !(file instanceof File) ||
            file.size <= 0 ||
            file.size > 10 * 1024 * 1024
          )
            throw fail('취합 사진의 형식 또는 용량을 확인해 주세요.');
          total += file.size;
          if (total > 30 * 1024 * 1024)
            throw fail('취합 사진은 총 30MB 이하만 가능합니다.', 413);
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (imageType(bytes)[0] !== 'image/jpeg')
            throw fail('취합 사진 변환에 실패했습니다.');
          images.push(bytes);
        }
        return await withDocumentLock(async () => {
          const check = async () => {
            const docs = await db(
              'driver_documents?select=id,document_type,request_id,uploaded_at&' + driverOwner + '=eq.' +
                enc(id),
              { token: documentToken(user) },
            );
            if (!matches(docs))
              throw fail(
                '취합 중 서류가 변경되었습니다. 다시 PDF 저장을 눌러 주세요.',
                409,
              );
          };
          await check();
          const target = (await settings()).folders.permit_pdf;
          if (!target?.driveId || !target?.folderId)
            throw fail('관리자가 PDF 저장 폴더를 먼저 설정해 주세요.', 409);
          const connection = await connected();
          const folder = await (
            await graph(
              '/drives/' +
                enc(target.driveId) +
                '/items/' +
                enc(target.folderId),
              connection.accessToken,
            )
          ).json();
          if (!folder.folder || folder.id !== target.folderId)
            throw fail('PDF 저장 폴더를 확인할 수 없습니다.', 502);
          const filename = documentFilename(
            await naming(user, d),
            'permit_pdf',
            'pdf',
            { includeCompany },
          );
          const path =
            '/drives/' +
            enc(target.driveId) +
            '/items/' +
            enc(target.folderId) +
            ':/' +
            enc(filename);
          const prior = (
            await db('driver_document_pdfs?select=*&' + driverOwner + '=eq.' + enc(id))
          )[0];
          const found = await graph(path, connection.accessToken, {
            allowMissing: true,
          });
          const existing = found ? await found.json() : null;
          if (
            existing &&
            !(
              prior?.drive_id === target.driveId &&
              prior?.file_name === filename &&
              (!prior.item_id || prior.item_id === existing.id)
            )
          )
            throw fail('PDF 폴더에 같은 이름의 다른 파일이 있습니다.', 409);
          const pdf = await buildPdf(images);
          if (pdf.length > 40 * 1024 * 1024)
            throw fail('PDF 용량이 너무 큽니다.', 413);
          await check();
          // Reserve the name before Graph I/O so interrupted writes can be retried.
          await db('driver_document_pdfs?on_conflict=' + driverOwner, {
            method: 'POST',
            prefer: 'resolution=merge-duplicates',
            body: {
              [erpDocuments ? 'erp_driver_id' : 'driver_id']: id,
              drive_id: target.driveId,
              file_name: filename,
              item_id: existing?.id || null,
              status: 'saving',
              source_versions: versions,
            },
          });
          const item = await (
            await graph(path + ':/content', connection.accessToken, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/pdf' },
              body: pdf,
            })
          ).json();
          if (item.size !== pdf.length)
            throw fail('PDF 저장 결과를 확인하지 못했습니다.', 502);
          await driver(user, id);
          await db('driver_document_pdfs?' + driverOwner + '=eq.' + enc(id), {
            method: 'PATCH',
            body: {
              item_id: item.id,
              status: 'saved',
              saved_at: new Date().toISOString(),
            },
          });
          return json({ saved: true, fileName: filename });
        });
      }
      if (action === 'remove') {
        const b = await req.json();
        await subject(user, b.driverId);
        if (
          !permittedKinds.includes(b.kind) ||
          typeof b.version !== 'string' ||
          !b.version
        )
          throw fail('삭제할 사진을 다시 확인해 주세요.');
        return await withDocumentLock(async () => {
          const candidates = await db(
            table +
              '?select=*&' +
              owner +
              '=eq.' +
              enc(b.driverId) +
              '&document_type=eq.' +
              enc(b.kind) +
              pageFilter(b),
            { token: documentToken(user) },
          );
          if (!candidates.length) return json({ removed: true });
          const item = candidates.find(
            (r) => (r.request_id || r.uploaded_at) === b.version,
          );
          if (!item)
            throw fail(
              '사진이 변경되었습니다. 목록을 다시 불러와 주세요.',
              409,
            );
          if ((item.request_id || item.uploaded_at) !== b.version)
            throw fail(
              '사진이 변경되었습니다. 새로고침 후 다시 확인해 주세요.',
              409,
            );
          const destination = (await settings()).folders.delete_archive;
          if (!destination?.driveId || !destination?.folderId)
            throw fail('관리자가 삭제 보관 폴더를 먼저 설정해 주세요.', 409);
          const ARCHIVE_DRIVE = destination.driveId.toUpperCase(),
            ARCHIVE_FOLDER = destination.folderId;
          if (item.drive_id.toUpperCase() !== ARCHIVE_DRIVE)
            throw fail('삭제 보관 폴더와 사진의 계정이 다릅니다.', 409);
          const connection = await connected();
          const folder = await (
            await graph(
              '/drives/' + enc(ARCHIVE_DRIVE) + '/items/' + enc(ARCHIVE_FOLDER),
              connection.accessToken,
            )
          ).json();
          if (
            !folder.folder ||
            folder.id !== ARCHIVE_FOLDER ||
            String(folder.parentReference?.driveId).toUpperCase() !==
              ARCHIVE_DRIVE
          )
            throw fail('삭제 보관 폴더를 확인할 수 없습니다.', 502);
          const path =
            '/drives/' + enc(item.drive_id) + '/items/' + enc(item.item_id);
          const original = await (
            await graph(path, connection.accessToken)
          ).json();
          if (original.parentReference?.id !== ARCHIVE_FOLDER) {
            const dot = item.file_name.lastIndexOf('.');
            const name =
              (dot < 0 ? item.file_name : item.file_name.slice(0, dot)).slice(
                0,
                160,
              ) +
              '_삭제_' +
              filePart(item.item_id, '사진') +
              (dot < 0 ? '' : item.file_name.slice(dot));
            const moved = await (
              await graph(path, connection.accessToken, {
                method: 'PATCH',
                headers: {
                  'Content-Type': 'application/json',
                  ...(original.eTag ? { 'If-Match': original.eTag } : {}),
                },
                body: JSON.stringify({
                  parentReference: { id: ARCHIVE_FOLDER },
                  name,
                  '@microsoft.graph.conflictBehavior': 'fail',
                }),
              })
            ).json();
            if (
              moved.id !== item.item_id ||
              moved.parentReference?.id !== ARCHIVE_FOLDER
            )
              throw fail('사진 이동 결과를 확인하지 못했습니다.', 502);
          }
          await subject(user, b.driverId);
          if (item.request_id)
            await db('onedrive_uploads?request_id=eq.' + enc(item.request_id), {
              method: 'PATCH',
              body: { status: 'archived' },
            });
          const removed = await db(
            table +
              '?' +
              owner +
              '=eq.' +
              enc(b.driverId) +
              '&document_type=eq.' +
              enc(b.kind) +
              '&item_id=eq.' +
              enc(item.item_id) +
              '&uploaded_at=eq.' +
              enc(item.uploaded_at),
            { method: 'DELETE', prefer: 'return=representation' },
          );
          if (!removed?.length)
            throw fail(
              '사진 기록이 변경되었습니다. 새로고침 후 확인해 주세요.',
              409,
            );
          return json({ removed: true });
        });
      }
      if (action === 'download') {
        const b = await req.json();
        await subject(user, b.driverId);
        if (!permittedKinds.includes(b.kind))
          throw fail('서류 종류가 올바르지 않습니다.');
        const candidates = await db(
          table +
            '?select=drive_id,item_id,mime_type,request_id,uploaded_at&' +
            owner +
            '=eq.' +
            enc(b.driverId) +
            '&document_type=eq.' +
            enc(b.kind) +
            pageFilter(b),
          { token: documentToken(user) },
        );
        if (!candidates.length) throw fail('저장된 사진이 없습니다.', 404);
        if (!b.version && candidates.length > 1)
          throw fail(
            '여러 장의 사진이 있습니다. 목록을 새로고침해 주세요.',
            409,
          );
        const item = candidates.find(
          (r) => !b.version || (r.request_id || r.uploaded_at) === b.version,
        );
        if (!item)
          throw fail('사진이 변경되었습니다. 다시 취합해 주세요.', 409);
        if (b.version && (item.request_id || item.uploaded_at) !== b.version)
          throw fail('사진이 변경되었습니다. 다시 취합해 주세요.', 409);
        return await withDocumentLock(async () => {
          const connection = await connected();
          // Graph follows the temporary download redirect server-side, so storage host changes do not block saved photos.
          const res = await graph(
            '/drives/' +
              enc(item.drive_id) +
              '/items/' +
              enc(item.item_id) +
              '/content',
            connection.accessToken,
          );
          return new Response(res.body, {
            headers: {
              ...cors,
              'Content-Type': item.mime_type,
              'X-Content-Type-Options': 'nosniff',
              'Content-Disposition': 'inline',
            },
          });
        });
      }
      if (action === 'retry-health-expiry' && erpDocuments) {
        const { driverId, requestId, confirmedRevision } = await req.json();
        if (!/^[0-9a-f-]{36}$/i.test(requestId || '') ||
            (confirmedRevision !== undefined && (!Number.isSafeInteger(confirmedRevision) || confirmedRevision < 1)))
          throw fail('다시 저장할 보건증 요청을 확인해 주세요.');
        await subject(user, driverId);
        return await withDocumentLock(async () => json(await finishExpiry(user, driverId, requestId, confirmedRevision)));
      }
      if (action === 'upload') {
        if (Number(req.headers.get('content-length')) > LIMIT + 65536)
          throw fail('사진은 10MB 이하만 가능합니다.', 413);
        const form = await req.formData(),
          id = String(form.get('driverId') || ''),
          kind = String(form.get('kind') || ''),
          request = String(form.get('requestId') || ''),
          expiry = String(form.get('expiresOn') || '');
        const d = await subject(user, id);
        const erpExpiry = erpDocuments && !companyMode && kind === 'health_certificate';
        if (!permittedKinds.includes(kind) || !/^[0-9a-f-]{36}$/i.test(request))
          throw fail('업로드 정보가 올바르지 않습니다.');
        if (kind === 'health_certificate' && !validDate(expiry))
          throw fail('보건증 만료일을 입력해 주세요.');
        const companyOverride = form.has('companyId')
          ? String(form.get('companyId') || '')
          : undefined;
        if (companyOverride && !/^[0-9a-f-]{36}$/i.test(companyOverride))
          throw fail('운수사 선택값이 올바르지 않습니다.');
        const file = form.get('file');
        if (!(file instanceof File) || file.size === 0 || file.size > LIMIT)
          throw fail('사진은 10MB 이하만 가능합니다.', 413);
        const bytes = new Uint8Array(await file.arrayBuffer()),
          [mime, extension] = imageType(bytes);
        if (file.type !== mime)
          throw fail('파일 내용과 사진 형식이 일치하지 않습니다.');
        const fingerprint = await hash(bytes);
        return await withDocumentLock(async (holder) => {
          const completed = (
            await db(
              table +
                '?select=' +
                owner +
                ',document_type,uploaded_by' + (erpExpiry ? ',document_expiry' : '') + '&request_id=eq.' +
                request,
            )
          )[0];
          if (completed) {
            if (
              completed[owner] !== id ||
              completed.document_type !== kind ||
              completed.uploaded_by !== user.id
            )
              throw fail('업로드 요청이 일치하지 않습니다.', 409);
            return json(erpExpiry && completed.document_expiry ? await expiryAfterDocumentCommit(user, id, request) : { saved: true });
          }
          const connection = await connected(),
            folder = companyMode
              ? (await settings()).folders.company_permits
              : connection.folders[folderKind(kind)];
          if (!folder?.driveId || !folder?.folderId)
            throw fail(
              '관리자가 운수사 인허가 저장소를 먼저 등록해 주세요.',
              409,
            );
          let journal = (
            await db('onedrive_uploads?select=*&request_id=eq.' + request)
          )[0];
          let pageNumber = 0,
            filename = journal?.file_name;
          if (!filename) {
            if (companyMode) {
              if (kind.endsWith('_back')) {
                const pages = await db(
                  'company_documents?select=page_number&' + companyOwner + '=eq.' +
                    enc(id) +
                    '&document_type=eq.' +
                    enc(kind) +
                    '&order=page_number.desc&limit=1',
                );
                const reservations = await db(
                  'onedrive_uploads?select=page_number&' + companyOwner + '=eq.' +
                    enc(id) +
                    '&kind=eq.' +
                    enc(kind) +
                    '&order=page_number.desc.nullslast&limit=1',
                );
                pageNumber =
                  [...pages, ...reservations].reduce(
                    (max, row) => Math.max(max, row.page_number ?? -1),
                    -1,
                  ) + 1;
              }
              const centers = await db(
                'centers?select=name&code=eq.' + enc(d.center_code),
                { token: user.token },
              );
              filename = companyDocumentFilename(
                {
                  center:
                    { '001': '안산', '002': '평택' }[d.center_code] ||
                    centers[0]?.name ||
                    d.center_code,
                  company: d.name,
                },
                kind,
                extension,
                pageNumber,
              );
            } else {
              if (kind.endsWith('_back')) {
                const pages = await db(
                  'driver_documents?select=page_number&' + driverOwner + '=eq.' +
                    enc(id) +
                    '&document_type=eq.' +
                    enc(kind) +
                    '&order=page_number.desc&limit=1',
                );
                const reservations = await db(
                  'onedrive_uploads?select=page_number&' + driverOwner + '=eq.' +
                    enc(id) +
                    '&kind=eq.' +
                    enc(kind) +
                    '&order=page_number.desc.nullslast&limit=1',
                );
                pageNumber =
                  [...pages, ...reservations].reduce(
                    (max, row) => Math.max(max, row.page_number ?? -1),
                    -1,
                  ) + 1;
              }
              filename = documentFilename(
                await naming(user, d, companyOverride),
                kind,
                extension,
              ).replace(
                '.' + extension,
                (kind.endsWith('_back') ? String(pageNumber + 1) : '') +
                  '.' +
                  extension,
              );
            }
          }
          if (
            journal &&
            (journal.user_id !== user.id ||
              journal[owner] !== id ||
              journal.kind !== kind ||
              journal.content_hash !== fingerprint ||
              (erpExpiry && journal.document_expiry !== expiry))
          )
            throw fail(
              '기존 업로드 요청과 다릅니다. 사진을 다시 선택해 주세요.',
              409,
            );
          if (!journal) {
            journal = {
              request_id: request,
              user_id: user.id,
              [erpDocuments ? (companyMode ? 'erp_company_id' : 'erp_driver_id') : owner]: id,
              kind,
              drive_id: folder.driveId,
              folder_id: folder.folderId,
              file_name: filename,
              content_hash: fingerprint,
              page_number: pageNumber,
              ...(erpExpiry ? { document_expiry: expiry, expiry_expected_revision: d.revision } : {}),
            };
            await db('onedrive_uploads', { method: 'POST', body: journal });
          }
          if (journal.status === 'archived')
            throw fail(
              '이미 삭제한 업로드입니다. 사진을 새로 선택해 주세요.',
              409,
            );
          if (journal.status === 'committed')
            return json(erpExpiry && journal.document_expiry ? await expiryAfterDocumentCommit(user, id, request) : { saved: true });
          const path =
            '/drives/' +
            enc(journal.drive_id) +
            '/items/' +
            enc(journal.folder_id) +
            ':/' +
            enc(filename);
          const existingResponse = await graph(path, connection.accessToken, {
            allowMissing: true,
          });
          const existing = existingResponse
            ? await existingResponse.json()
            : null;
          if (existing) {
            const owners = await db(
              table +
                '?select=' +
                owner +
                ',document_type&drive_id=eq.' +
                enc(journal.drive_id) +
                '&item_id=eq.' +
                enc(existing.id),
            );
            if (
              owners.some(
                (row) => row[owner] !== id || row.document_type !== kind,
              ) ||
              (kind.endsWith('_back') &&
                owners.length &&
                journal.item_id !== existing.id) ||
              (!owners.length && journal.item_id !== existing.id)
            ) {
              throw fail(
                '대상 폴더에 같은 이름의 다른 파일이 있습니다. 파일명을 확인해 주세요.',
                409,
              );
            }
          }
          // Replace the current document in its category folder, never reuse bytes by size alone.
          const item = erpDocuments && journal.item_id && existing?.id === journal.item_id ? existing : await (
            await graph(path + ':/content', connection.accessToken, {
              method: 'PUT',
              headers: { 'Content-Type': mime },
              body: bytes,
            })
          ).json();
          if (item.size !== file.size)
            throw fail('저장 파일 크기를 확인할 수 없습니다.', 502);
          await db('onedrive_uploads?request_id=eq.' + request, {
            method: 'PATCH',
            body: { item_id: item.id },
          });
          // Recheck caller visibility after external I/O.
          await subject(user, id);
          if (erpDocuments) {
            await db('rpc/onedrive_commit_erp_document', {
              method: 'POST', body: {
                p_user: user.id, p_id: id, p_company: companyMode, p_kind: kind, p_item: item.id,
                p_mime: mime, p_size: file.size, p_request: request, p_holder: holder,
              },
            });
            return json(erpExpiry ? await expiryAfterDocumentCommit(user, id, request) : { saved: true });
          }
          await db(
            'rpc/' +
              (companyMode
                ? 'onedrive_commit_company_document'
                : 'onedrive_commit_document'),
            {
              method: 'POST',
              body: {
                p_user: user.id,
                [companyMode ? 'p_company' : 'p_driver']: id,
                p_kind: kind,
                p_drive: journal.drive_id,
                p_item: item.id,
                p_filename: filename,
                p_mime: mime,
                p_size: file.size,
                p_expiry: kind === 'health_certificate' ? expiry : null,
                p_request: request,
                p_holder: holder,
              },
            },
          );
          return json({ saved: true });
        });
      }
      return json({ error: '지원하지 않는 요청입니다.' }, 404);
    } catch (error) {
      // Never serialize upstream errors, OAuth codes, tokens, file names or URLs.
      const message = error.status
        ? error.message
        : '처리 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.';
      if (action === 'callback')
        return new Response(message, {
          status: error.status || 500,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          },
        });
      return json({ error: message }, error.status || 500);
    }
  };
}

