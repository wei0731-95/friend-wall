import type { MetadataRoute } from 'next';

/** 手機「加到主畫面」時的名稱和顏色 */
export default function manifest(): MetadataRoute.Manifest {
  return { name: '協作牆', short_name: '協作牆', start_url: '/', display: 'standalone', background_color: '#eef1f5', theme_color: '#17253a', icons: [{ src: '/icon.svg', type: 'image/svg+xml', sizes: 'any' }] };
}
