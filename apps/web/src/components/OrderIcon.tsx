const paths = {
  pin: "M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  orders: "M5 3l3 2 4-2 4 2 3-2v18l-3-2-4 2-4-2-3 2ZM9 9h6m-6 4h5",
  profile: "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0",
  logout: "M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5",
  basket: "M3 10h18l-2.5 10h-13ZM6 10l4-6m8 6-4-6m-4 10v2m4-2v2",
  store: "M4 12v9h16v-9M2 9l2-6h16l2 6a3.33 3.33 0 0 1-6.67 0 3.33 3.33 0 0 1-6.66 0A3.33 3.33 0 0 1 2 9Zm8 12v-6h4v6",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2",
  plus: "M5 12h14M12 5v14",
  next: "M4 12h16m-6-6 6 6-6 6",
  send: "M12 20V4m-7 7 7-7 7 7",
  edit: "m4 16 12-12a2.8 2.8 0 0 1 4 4L8 20l-5 1Zm10-10 4 4",
  down: "m6 9 6 6 6-6",
};

export function OrderIcon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
