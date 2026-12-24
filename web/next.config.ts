import path from 'node:path';
import type { NextConfig } from 'next';

const config: NextConfig = {
  // 本機試用時的內嵌資料庫含 WASM，不能打包。
  serverExternalPackages: ['@electric-sql/pglite', 'postgres'],
  turbopack: { root: path.join(import.meta.dirname, '..') },
  outputFileTracingRoot: path.join(import.meta.dirname, '..'),
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
        ],
      },
    ];
  },
};
export default config;
