import { randomBytes } from 'node:crypto';

/** Slug y título del problema sembrado por `pnpm stack:seed`. */
export const A_MAS_B = { slug: 'a-mas-b', title: 'A + B' } as const;

export const CPP_ACCEPTED = `#include <iostream>
int main() {
  long long a, b;
  std::cin >> a >> b;
  std::cout << a + b << "\\n";
  return 0;
}
`;

/**
 * Correcta, pero espera 300 ms por caso (5 casos en A + B, límite de 1000 ms por caso): el
 * veredicto tarda al menos 1,5 s. Sin la espera el judge puede terminar (~400 ms) antes de que
 * la página de la submission consulte su estado; entonces el front ya recibe el veredicto final,
 * no se suscribe y no hay nada "en vivo" que verificar.
 */
export const CPP_ACCEPTED_SLOW = `#include <chrono>
#include <iostream>
#include <thread>
int main() {
  std::this_thread::sleep_for(std::chrono::milliseconds(300));
  long long a, b;
  std::cin >> a >> b;
  std::cout << a + b << "\\n";
  return 0;
}
`;

export const PYTHON_WRONG_ANSWER = `a, b = map(int, input().split())
print(a + b + 1)
`;

export const CPP_WRONG_ANSWER = `#include <iostream>
int main() {
  long long a, b;
  std::cin >> a >> b;
  std::cout << a + b + 1 << "\\n";
  return 0;
}
`;

/** Etiquetas de veredicto que muestra el front (apps/web/src/lib/format.ts). */
export const VERDICT_TEXT = {
  ACCEPTED: 'Aceptado',
  WRONG_ANSWER: 'Respuesta incorrecta',
} as const;

export interface TestUser {
  username: string;
  email: string;
  password: string;
}

/**
 * Usuario nuevo con nombre único por corrida (y por llamada), para repetir las pruebas sin
 * `infra:reset`. Cumple el formato de username: `[A-Za-z0-9_-]{3,32}`.
 */
export function uniqueUser(prefix = 'e2e'): TestUser {
  const suffix = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const username = `${prefix}_${suffix}`.slice(0, 32);
  return {
    username,
    email: `${username}@example.com`,
    password: `pw_${randomBytes(8).toString('hex')}`,
  };
}
