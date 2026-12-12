// The app is served under a sub-path (pharrgo.com/work/usa-security-connect/).
// BASE_URL always ends in a slash; withBase('/apply') -> '/work/usa-security-connect/apply'.
export const BASE = import.meta.env.BASE_URL;
export const ROUTER_BASENAME = BASE.replace(/\/$/, '');
export const withBase = (path) => (path.startsWith('/') ? ROUTER_BASENAME + path : path);
