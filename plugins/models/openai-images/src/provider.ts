import { ApplicationError } from '@hi-harness/contracts';
import { readMediaResponse } from '@hi-harness/plugin-sdk';

type Connection = { baseUrl: string; model: string; headers: Record<string, string> };
const imageLimit = 16 * 1024 * 1024;
export async function generateImage(config: Connection, prompt: string, signal: AbortSignal) {
  const { model, baseUrl } = config;
  const { origin, hostname } = new URL(baseUrl);
  let endpoint = baseUrl + '/images/generations';
  let headers = config.headers;
  let body: object = { model, prompt, n: 1 };
  switch (hostname) {
    case 'dashscope.aliyuncs.com':
      endpoint = origin + '/api/v1/services/aigc/multimodal-generation/generation';
      body = {
        model,
        input: { messages: [{ role: 'user', content: [{ text: prompt }] }] },
        parameters: { size: '1024*1024', watermark: false },
      };
      break;
    case 'generativelanguage.googleapis.com':
      endpoint =
        origin +
        '/v1beta/models/' +
        encodeURIComponent(model.replace(/^models\//, '')) +
        ':generateContent';
      headers = { 'x-goog-api-key': (headers.authorization ?? '').replace(/^Bearer /, '') };
      body = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
      };
      break;
    case 'openrouter.ai':
      endpoint = baseUrl + '/images';
      body = { model, prompt };
      break;
    case 'api.x.ai':
    case 'ark.cn-beijing.volces.com':
      body = { model, prompt, response_format: 'b64_json' };
      break;
    case 'api.siliconflow.cn':
    case 'open.bigmodel.cn':
      body = { model, prompt };
      break;
    default:
      if (/^dall-e-/i.test(model)) body = { ...body, response_format: 'b64_json' };
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApplicationError('unavailable', 'Image provider returned HTTP ' + response.status);
  }
  const result = JSON.parse((await readMediaResponse(response, 32 * 1024 * 1024)).toString('utf8'));
  const inline =
    result.data?.[0]?.b64_json ??
    result.candidates?.[0]?.content?.parts?.find((part: { inlineData?: object }) => part.inlineData)
      ?.inlineData?.data;
  let bytes: Buffer;
  if (typeof inline === 'string') {
    bytes = Buffer.from(inline.replace(/^data:image\/[\w.+-]+;base64,/, ''), 'base64');
  } else {
    const link =
      result.output?.choices?.[0]?.message?.content?.find((part: { image?: string }) => part.image)
        ?.image ??
      result.images?.[0]?.url ??
      result.data?.[0]?.url;
    const url = new URL(link);
    const allowed: Record<string, RegExp> = {
      'dashscope.aliyuncs.com': /\.aliyuncs\.com$/,
      'api.siliconflow.cn': /\.(aliyuncs\.com|siliconflow\.cn|siliconflow\.com)$/,
      'open.bigmodel.cn': /\.(bigmodel\.cn|bigmodel\.com|zhipuai\.cn|zhipuai\.com)$/,
    };
    if (
      url.username ||
      url.password ||
      (url.origin !== origin &&
        !(url.protocol === 'https:' && !url.port && allowed[hostname]?.test(url.hostname)))
    )
      throw new Error('unexpected_image_location');
    const download = await fetch(url, { redirect: 'error', signal });
    if (!download.ok) {
      await download.body?.cancel();
      throw new Error('image_download_failed');
    }
    bytes = await readMediaResponse(download, imageLimit);
  }
  if (bytes.length > imageLimit) throw new Error('image_too_large');
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return { bytes, extension: 'png' };
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return { bytes, extension: 'jpg' };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return { bytes, extension: 'webp' };
  throw new Error('invalid_image');
}
