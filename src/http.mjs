// 极简 JSON HTTP 路由（零依赖）。
import { createServer } from 'node:http';

export function json(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw Object.assign(new Error('请求体不是合法 JSON'), { httpStatus: 400 });
  }
}

/**
 * 路由表：[method, pattern] => handler(params, body, req)。
 * pattern 段以 : 开头表示路径参数。
 */
export function createJsonRouter(routes) {
  const compiled = routes.map(([method, pattern, handler]) => ({
    method,
    segments: pattern.split('/').filter(Boolean),
    handler,
  }));

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);
    const query = Object.fromEntries(url.searchParams);
    try {
      for (const route of compiled) {
        if (route.method !== req.method || route.segments.length !== segments.length) continue;
        const params = {};
        const matched = route.segments.every((seg, i) => {
          if (seg.startsWith(':')) {
            params[seg.slice(1)] = decodeURIComponent(segments[i]);
            return true;
          }
          return seg === segments[i];
        });
        if (!matched) continue;
        const body = req.method === 'GET' ? {} : await readJson(req);
        const result = await route.handler(params, { ...body, ...query }, req);
        return json(res, result?.httpStatus ?? 200, result?.body ?? result ?? { ok: true });
      }
      json(res, 404, { error: 'not-found', path: url.pathname });
    } catch (error) {
      json(res, error.httpStatus ?? 500, { error: error.message });
    }
  });
}

export function listen(server, port) {
  return new Promise(resolve => server.listen(port, () => resolve(server.address().port)));
}
