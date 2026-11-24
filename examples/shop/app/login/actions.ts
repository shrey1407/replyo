'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { USER_COOKIE, USERS } from '../../lib/users';

export async function login(formData: FormData) {
  const user = USERS.find((candidate) => candidate.id === formData.get('user'));
  if (!user) redirect('/login');
  (await cookies()).set(USER_COOKIE, user.id, { httpOnly: true, sameSite: 'lax', path: '/' });
  redirect('/');
}

export async function logout() {
  (await cookies()).delete(USER_COOKIE);
  redirect('/');
}
