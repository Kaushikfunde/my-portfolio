import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react-swc'

export default defineConfig(({ isSsrBuild }) => ({
  plugins: [react()],
  publicDir: isSsrBuild ? false : 'public',
  ssr: {
    noExternal: ['gsap', 'lenis', 'lucide-react'],
  },
}))
