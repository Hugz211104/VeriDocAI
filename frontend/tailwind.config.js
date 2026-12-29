/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Fira Sans"', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['"Fira Code"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      colors: {
        brand: {
          primary: '#7C3AED',
          'primary-hover': '#6D28D9',
          secondary: '#A78BFA',
          accent: '#0891B2',
          'accent-strong': '#0E7490',
          bg: '#FAF5FF',
          ink: '#1E1B4B',
          muted: '#ECEEF9',
          'muted-ink': '#475569',
          border: '#DDD6FE',
        },
      },
    },
  },
  plugins: [],
};
