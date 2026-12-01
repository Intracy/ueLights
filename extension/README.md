# ueLights Twitch-Panel

Ein Panel unter deinem Stream: Zuschauer wählen einen Licht-Effekt, bezahlen mit **Bits** direkt im Panel (oder lösen die verknüpfte **Kanalpunkte**-Belohnung ein) und ueLights spielt den passenden Alert auf deinen Lichtern.

<p align="center"><img src="../docs/images/twitch-panel.png" alt="ueLights-Panel auf Twitch: Bits, Kanalpunkte, Offline" width="100%"></p>

## So funktioniert es

```mermaid
flowchart LR
  V["Zuschauer<br/>Panel unter dem Stream"] -- "useBits(SKU)" --> T["Twitch"]
  T -- "Käufe (abgefragt alle 3 s)" --> U["ueLights<br/>NAS / PC"]
  U -- "Katalog + Bits-Produkte" --> T
  U -- "Status · „X hat Y ausgelöst“<br/>(Extension-PubSub)" --> T --> V
  U --> L["Lichter<br/>Twinkly · Govee · amaran · Hue"]
```

- **Kein eigener Server im Internet, keine Portfreigabe.** Twitch hostet das Panel. ueLights baut nur ausgehende Verbindungen auf: es überträgt den Katalog, legt die Bits-Produkte an, holt Käufe ab und sendet den Status ans Panel.
- **Effekte und Preise pflegst du in ueLights** – entweder direkt im Alert (Haken **„Im Twitch-Panel anbieten“** bei Bits- und Kanalpunkte-Alerts) oder als eigene Panel-Effekte auf der Seite *Panel*.
- **Alert-Angebote:** Ein Bits-Kauf im Panel löst genau diesen Alert aus, unabhängig von seiner Betragsbedingung (bei Stufen wählt der Preis die Stufe). Bei Kanalpunkte-Alerts zeigt das Panel die Belohnung des Alerts mit ihren Kosten. Änderungen am Alert landen nach dem Speichern automatisch im Panel. „An Twitch senden“ aktualisiert das Panel sofort bei allen Zuschauern.
- **Bits:** Jeder Effekt mit Bits-Preis wird ein Bits-Produkt (SKU `uel_…`) deiner Erweiterung. Entfernte Effekte laufen bei Twitch automatisch ab.
- **Kanalpunkte:** Twitch erlaubt Kanalpunkte nur im Chat-Menü, nicht in Erweiterungen. Das Panel zeigt verknüpfte Belohnungen mit Kosten und erklärt den Weg; ausgelöst wird über die bestehende Twitch- oder StreamElements-Anbindung. Ein Alert mit Trigger *Twitch-Panel* greift bei beiden Bezahlarten.
- **Sicherheit für Zuschauer:** Ist ueLights offline, pausiert oder in der Ruhezeit, sperrt das Panel den Bits-Kauf. Käufe, die ueLights erst nach über 10 Minuten sieht, werden nur protokolliert. Blitze in der Vorschau sind auf 2 pro Sekunde begrenzt.

## Einrichten

Voraussetzung für Bits: Affiliate oder Partner, und in der Twitch-Entwicklerkonsole die Monetarisierung für Erweiterungen eingerichtet.

1. **Zip bauen:** `npm run build:extension` → `release/ueLights-Twitch-Panel.zip` (liegt auch jedem GitHub-Release bei).
2. **Erweiterung anlegen:** [dev.twitch.tv/console/extensions](https://dev.twitch.tv/console/extensions) → *Erweiterung erstellen* → Typ **Panel**.
3. **Version einstellen** (*Asset-Hosting* / *Funktionen*):
   - Panel-Viewer-Pfad `panel.html`, Panelhöhe `500`
   - Konfigurationspfad `config.html`
   - Konfigurationsdienst: **Erweiterungs-Konfigurationsdienst** verwenden
   - **Bits-Unterstützung** aktivieren
4. **Dateien hochladen:** *Dateien* → Zip hochladen → *Hosted Test*.
5. **In ueLights eintragen** (*Einstellungen → Twitch-Panel*), Werte aus den *Erweiterungseinstellungen*:
   - Client-ID der Erweiterung
   - Erweiterungsgeheimnis (Base64, unter *Erweiterungsgeheimnisse*)
   - Client-Secret (für Bits)
   - Kanal-ID: kommt automatisch aus der Twitch-Anmeldung in ueLights, sonst eintragen
6. **Effekte anbieten:** Im Alert (Trigger Bits oder Kanalpunkte) unter **Twitch-Panel** den Haken setzen, Preis und Aussehen wählen, speichern. Alternativ Seite *Panel* → *Neuer Effekt*.
7. **Panel aktivieren:** Twitch → *Creator Dashboard → Erweiterungen* → ueLights installieren → als Panel aktivieren.
8. **Testen:** Solange **Testmodus** an ist, sind die Bits-Produkte „in Entwicklung“ – im Hosted Test kosten Käufe keine echten Bits.
9. **Live gehen:** *Zur Prüfung einreichen* (Bits-Erweiterungen prüft Twitch immer). Unter *Kanal-Allowlist* nur deinen Kanal eintragen, dann kann niemand sonst sie installieren. Nach der Freigabe **Testmodus in ueLights ausschalten** – erst dann sind die Produkte für Zuschauer kaufbar.

## Lokal ansehen

```bash
npm run extension:preview   # http://localhost:8790 – Twitch ist nachgebaut
```

## Dateien

| Datei | Zweck |
| --- | --- |
| `panel.html` · `panel.css` · `panel.js` | Das Panel (ohne Build-Schritt, ohne Inline-Skripte – so wie Twitch es verlangt) |
| `config.html` · `config.css` · `config.js` | Konfigurationsseite im Creator Dashboard (verweist auf ueLights) |
| `dev/` | Nachgebautes Twitch für die Vorschau – kommt nicht ins Zip |
| `../server/src/sources/twitch-panel.ts` | Gegenstück in ueLights: Katalog, Bits-Produkte, Käufe, Status |
