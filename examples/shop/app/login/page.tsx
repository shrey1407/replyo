import { USERS } from '../../lib/users';
import { login } from './actions';

export default function Login() {
  return (
    <>
      <h1>Log in</h1>
      <p>A pretend login: pick a customer.</p>
      <div className="shop-users">
        {USERS.map((user) => (
          <form key={user.id} action={login}>
            <input type="hidden" name="user" value={user.id} />
            <button type="submit" className="shop-button">
              Log in as {user.name}
            </button>
          </form>
        ))}
      </div>
    </>
  );
}
