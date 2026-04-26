# LifeLauncher

Исправленная версия проекта.

## Что исправлено

- Никнейм теперь можно полностью стереть: поле не возвращает `Steve` во время ввода. Запуск блокируется, пока ник пустой.
- Список версий Minecraft кэшируется в `%APPDATA%/.life-launcher/version_manifest_cache.json`, поэтому окно открывается быстрее и не скачивает manifest каждый раз.
- Кнопка обновления списка версий делает принудительное обновление кэша.
- Добавлен IPC `get-version-manifest` и `check-launcher-updates`.
- Auto-update через GitHub Release оставлен через `electron-updater` / `electron-builder`.

## Настройка GitHub auto-update

1. В `package.json` замени:
   - `YOUR_GITHUB_NICK` на свой ник или организацию GitHub.
   - `repo` оставь `life-launcher` или укажи имя своего репозитория.
2. Создай репозиторий на GitHub.
3. Загрузи туда весь исходный проект: `package.json`, `main.js`, `preload.js`, папки `renderer`, `assets`, `.github`, конфиги JSON.
4. Для сборки локально выполни:
   ```bash
   npm install
   npm run publish
   ```
   Нужен переменный окружения `GH_TOKEN` с правом создавать Releases.
5. В GitHub Release должны появиться файлы Windows-сборки: `.exe`, `.blockmap`, `latest.yml`. Их нельзя удалять — по ним лаунчер понимает, что есть обновление.
6. При следующем обновлении просто увеличь `version` в `package.json`, закоммить код и снова запусти публикацию.

## GitHub Actions

В проект добавлен workflow `.github/workflows/release.yml`. Он собирает релиз при создании тега вида `v1.0.1`.

```bash
git tag v1.0.1
git push origin v1.0.1
```

