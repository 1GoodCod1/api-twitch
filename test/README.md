# Тесты Backend

## Unit-тесты

```bash
npm test
npm run test:cov    # с отчётом покрытия
npm run test:log    # с выводом console.log по каждому тесту (--verbose)
```

### Что значит отчёт coverage (npm run test:cov)

Таблица после тестов — это **покрытие кода**:

| Колонка    | Значение |
|-----------|----------|
| **% Stmts** | Доля выполненных операторов (строк кода). |
| **% Branch** | Доля проверенных веток (if/else, тернарники). |
| **% Funcs** | Доля вызванных функций/методов. |
| **% Lines** | Доля выполненных строк. |
| **Uncovered Line #s** | Номера строк, которые ни разу не выполнились. |

Общий процент по проекту низкий, если тесты есть только в части модулей (participants, auth, giveaways, select-winner). Остальные файлы без тестов дают 0%.

---

## Как увидеть console.log в тестах

- **Unit-тесты (Jest):** по умолчанию `console.log` из тестов выводится в терминал. Чтобы вывод был по одному тесту и не терялся в общем логе, запускайте:
  ```bash
  npm run test:log
  ```
  (то же, что `jest --verbose` — печатается имя каждого теста и весь stdout).

- **E2E:** то же самое — логи из тестов идут в терминал при `npm run test:e2e`.

- **Нагрузочный тест (test:load):** это не Jest, а отдельный скрипт на ts-node. Все `console.log` из `participant-registration.load.ts` сразу пишутся в терминал (отчёт в конце: время 200 участников, пропускная способность и т.д.). Чтобы не буферизовало вывод в длинных циклах, можно добавить в скрипт периодический вывод (см. комментарии в файле).

---

## E2E и нагрузочные тесты

См. корневой README или .env.test.example: нужны тестовая БД и Redis, затем `npm run test:e2e:up`, `npm run test:e2e:migrate`, `npm run test:e2e` и при необходимости `npm run test:load`.

### Пайплайн IRC → Bull → addParticipant → WebSocket

В **test/pipeline.e2e-spec.ts** проверяется:

- **Bull:** добавление джобы в очередь `chat-messages` (формат события как от IRC).
- **Обработчик:** TwitchChatService обрабатывает джобу → `handleChatMessage` → `addParticipant`.
- **БД:** участники появляются в БД и в GET `/participants/giveaway/:id`.
- **WebSocket:** клиент подключается к namespace `/giveaways` с JWT, входит в комнату розыгрыша, после добавления участника через очередь получает событие `participant-joined` (через Redis pub/sub и WebsocketGateway).

IRC в E2E не подключается к Twitch; сообщение чата симулируется тем же payload, что кладёт в очередь TwitchIrcService при событии `message`. Контракт формата события описан в **src/twitch-chat/twitch-chat.service.spec.ts**.
