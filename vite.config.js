import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react-swc'

// Start fetching the lazily loaded 3D hero chunk as soon as the HTML is
// parsed, in parallel with the entry bundle, instead of waiting for hydration
// to trigger the dynamic import.
const preloadAluChip = () => ({
  name: 'preload-alu-chip',
  apply: 'build',
  enforce: 'post',
  transformIndexHtml: {
    order: 'post',
    handler(html, ctx) {
      const chunk = Object.values(ctx.bundle || {}).find(
        (item) =>
          item.type === 'chunk' &&
          item.facadeModuleId &&
          item.facadeModuleId.replace(/\\/g, '/').endsWith('/src/components/AluChip3D.tsx')
      )
      if (!chunk) return html
      return {
        html,
        tags: [
          {
            tag: 'link',
            attrs: {
              rel: 'modulepreload',
              crossorigin: '',
              href: `/${chunk.fileName}`,
            },
            injectTo: 'head-prepend',
          },
        ],
      }
    },
  },
})

export default defineConfig(({ isSsrBuild }) => ({
  plugins: [react(), preloadAluChip()],
  publicDir: isSsrBuild ? false : 'public',
  ssr: {
    noExternal: ['gsap', 'lenis', 'lucide-react'],
  },
}))
