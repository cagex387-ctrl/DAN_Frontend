// Which of the two worlds a URL belongs to. Everything under /club is the floor; everything else
// is the ticketed door. The URL is the single source of truth, so the navigation can never show one
// world while the screen shows the other.
export const isClubPath = (pathname) => pathname === '/club' || pathname.startsWith('/club/');
