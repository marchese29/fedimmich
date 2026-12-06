import { loginDto, signupDto } from 'src/fixtures.js';
import request from 'supertest';

export type Instance = { name: string; url: string; user: { name: string; email: string } };
export type Login = { userId: string; accessToken: string };

const instance = (key: string, port: number, user: string): Instance => ({
  name: `${key}.example:2283`,
  url: `http://127.0.0.1:${port}`,
  user: { name: user, email: `${user.toLowerCase()}@${key}.example` },
});

export const instances = {
  a: instance('a', 2291, 'Dan'),
  b: instance('b', 2292, 'Bob'),
  c: instance('c', 2293, 'Carol'),
};

const password = 'password';

/** Runs `check` until it stops throwing, or throws its last error after `timeoutMs`. */
export const eventually = async <T>(check: () => Promise<T> | T, timeoutMs: number, intervalMs = 500): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
};

const login = async ({ url }: Instance, email: string, password: string): Promise<Login | undefined> => {
  const { status, body } = await request(url).post('/api/auth/login').send({ email, password });
  return status === 201 ? { userId: body.userId, accessToken: body.accessToken } : undefined;
};

const mustLogin = async (instance: Instance, email: string, password: string) => {
  const result = await login(instance, email, password);
  if (!result) {
    throw new Error(`Cannot log in as ${email} on ${instance.name}`);
  }
  return result;
};

/** Signs up the admin and creates the instance's user, unless they exist. */
export const seed = async (instance: Instance): Promise<{ admin: Login; user: Login }> => {
  const { email, password: adminPassword } = loginDto.admin;
  let admin = await login(instance, email, adminPassword);
  if (!admin) {
    await request(instance.url).post('/api/auth/admin-sign-up').send(signupDto.admin).expect(201);
    admin = await mustLogin(instance, email, adminPassword);
  }

  let user = await login(instance, instance.user.email, password);
  if (!user) {
    await request(instance.url)
      .post('/api/admin/users')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ ...instance.user, password })
      .expect(201);
    user = await mustLogin(instance, instance.user.email, password);
  }

  return { admin, user };
};
