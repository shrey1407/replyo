import { cookies } from 'next/headers';

/**
 * A pretend login, so the example can show a logged-in user's chat. A real shop has real
 * accounts; what matters is that only the server decides who the user is.
 */
export interface ShopUser {
  id: string;
  name: string;
  email: string;
  phone: string;
}

/** Their orders are in Replyo's demo data (DEMO_ORDERS_CSV in packages/core/src/skills/demo.ts). */
export const USERS: readonly ShopUser[] = [
  { id: 'cust-asha', name: 'Asha Verma', email: 'asha@example.com', phone: '+919812345678' },
  { id: 'cust-ravi', name: 'Ravi Kumar', email: 'ravi@example.com', phone: '+919876500000' },
  { id: 'cust-meera', name: 'Meera Iyer', email: 'meera@example.com', phone: '+919845012345' },
];

export const USER_COOKIE = 'shop_user';

export async function currentUser(): Promise<ShopUser | undefined> {
  const id = (await cookies()).get(USER_COOKIE)?.value;
  return USERS.find((user) => user.id === id);
}
