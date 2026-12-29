// Vite sets BASE_URL from the `base` config, which is
// /wake-up-for-suhoor-v1/ on GitHub Pages and / on Vercel.
const BASE_URL = import.meta.env.BASE_URL.replace(/\/$/, '');

export const getAssetPath = (path: string) => {
    // Remove leading slash if it exists
    const cleanPath = path.startsWith('/') ? path.slice(1) : path;
    return `${BASE_URL}/${cleanPath}`;
};
