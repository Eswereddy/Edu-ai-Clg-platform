// Per-college branding: name, tagline, accent colour and logo, stored in the settings table.
const settings = require('./settings');
const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_LOGO_BYTES = 150 * 1024;

function sniff(buf) {
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

function get() {
  return {
    name: settings.get('brand.name') || process.env.COLLEGE_NAME || 'EduAI College',
    tagline: settings.get('brand.tagline') || '',
    color: settings.get('brand.color') || '',
    hasLogo: Boolean(settings.get('brand.logo')),
    logoVersion: settings.get('brand.logo_v') || '0',
  };
}

function logo() {
  const raw = settings.get('brand.logo'); if (!raw) return null;
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(raw); if (!m) return null;
  return { type: m[1], buffer: Buffer.from(m[2], 'base64') };
}

function update(input, userId) {
  const body = input || {};
  if (body.name !== undefined) {
    const n = String(body.name).trim();
    if (n.length < 2 || n.length > 80) throw bad('College name must be 2-80 characters');
    settings.set('brand.name', n, userId);
  }
  if (body.tagline !== undefined) {
    const t = String(body.tagline).trim();
    if (t.length > 140) throw bad('Tagline must be at most 140 characters');
    settings.set('brand.tagline', t, userId);
  }
  if (body.color !== undefined) {
    const c = String(body.color).trim();
    if (c && !COLOR.test(c)) throw bad('Colour must look like #0e7490');
    settings.set('brand.color', c, userId);
  }
  if (body.logoDataUrl !== undefined) {
    if (body.logoDataUrl === null || body.logoDataUrl === '') { settings.set('brand.logo', '', userId); }
    else {
      const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.logoDataUrl));
      if (!m) throw bad('Logo must be a PNG, JPEG or WebP image');
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length > MAX_LOGO_BYTES) throw bad('Logo must be under 150 KB');
      const type = sniff(buf); if (!type) throw bad('That file is not a valid PNG, JPEG or WebP image');
      settings.set('brand.logo', `data:${type};base64,${buf.toString('base64')}`, userId);
    }
    settings.set('brand.logo_v', String(Date.now()), userId);
  }
  return get();
}

module.exports = { get, logo, update };
