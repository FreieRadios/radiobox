# Umschalter vor dem Optimod

Für die Haustechnik: was gebaut werden muss, damit der Playout-Rechner
(rz-playout, Lenovo M920q mit ESI MAYA22) das Signal ins Optimod übernehmen
kann. Stand: 7. Dezember 2026.

## Wozu

**Heute** erledigen zwei Raspberry Pis die Arbeit ohne Menschen am Pult:

- Die **radiobox** im Technikraum nimmt hinter dem Optimod auf, schneidet die
  Sendungen für die Mediathek und spielt am nächsten Tag die Wiederholung
  (2–14 Uhr). Die Wiederholung kommt über den Pegelregler und das
  DCF-Umschaltrelais hinter dem Optimod dazu, die DCF-Uhr schaltet um.
- Die **studiobox** am Pult im Hauptstudio spielt vorproduzierte Sendungen
  ein. Das klappt nur, wenn das Pult an ist und jemand den richtigen Regler
  offen gelassen hat.

**Künftig** übernimmt ein einziger Rechner beides, und zwar vor dem Optimod:

- **Wiederholungen** von 2 bis 14 Uhr.
- **Vorproduzierte Sendungen** in ihrem Sendeplatz, auch tagsüber. Die
  Sendungsmachenden laden sie in zappa hoch, niemand muss dafür ins Studio.
- **Sendungen von außen** (z. B. eine Live-Sendung von einem anderen Ort, als
  Stream), ebenfalls ohne Pult.
- **Aufnahme** jeder Sendung, für die Mediathek und die Wiederholung (siehe
  unten).

In diesen Zeiten schaltet er das Studio weg und sich selbst auf das Optimod.
Sonst läuft das Studio wie heute, und bei jeder Störung auch. Das Studio hat
immer Vorrang.

Was das bringt:

- Alles, was gesendet wird, läuft durch dieselbe Kette (Optimod, Limiter).
  Die Wiederholung klingt wie die Live-Sendung.
- Keine Vorproduktion hängt mehr an einem Pult, das aus ist, oder an einem
  vergessenen Regler.
- Ein Rechner mit SSD statt zwei Pis mit SD-Karten. Der Pegelregler
  Wiederholung, das DCF-Umschaltrelais und die DCF-Uhr werden nach dem
  Parallelbetrieb nicht mehr gebraucht (DCF-Relais bleibt auf „Live“).

## Einbauort

Zwischen dem Ausgang des Umschaltrelais (Hauptstudio / rotes Studio) und dem
Eingang des Optimod. So gilt er für beide Studios.

```
Umschaltrelais ───── Ruhekontakt ──────┐
                                       ├──► Optimod-Eingang (weiter wie heute)
MAYA22 Ausgang ─ Ü ─ Arbeitskontakt ───┘        │
                                                └─ Ü ─► MAYA22 Eingang (Aufnahme)
                                    Ü = Übertrager
```

## Audio

1. **Stromlos = Studio.** Das Relais schaltet L und R symmetrisch, also beide
   Adern je Kanal: vier Pole, z. B. zwei zweipolige Signalrelais mit
   Goldkontakten. Im Ruhezustand liegt das Studio am Optimod.
2. **Nichts Aktives im Studioweg.** Fällt der Rechner, das Netzteil des
   Umschalters oder der Umschalter selbst aus, kommt das Studio durch.
3. **Ausgang des Rechners:** Die MAYA22 hat unsymmetrische Cinch-Ausgänge auf
   Consumer-Pegel (−10 dBV). Bitte über Übertrager symmetrieren (freie Kanäle
   der Stage Line LTR-104?) und auf Studiopegel bringen. Abgleich: Der Rechner
   gibt einen Testton aus (1 kHz, −18 dBFS). Er soll am Optimod denselben Pegel
   haben wie der Bezugspegel vom Pult.
4. **Aufnahme-Abgriff:** Hinter dem Umschalter, also genau das, was ins
   Optimod geht, parallel abgreifen. Über einen Übertrager (Masse getrennt,
   kein Brummen), auf den Line-Eingang (Cinch) der MAYA22. Der lauteste
   Pultpegel muss unter Vollaussteuerung bleiben. Der Abgriff darf den Weg ins
   Optimod nicht verändern, auch nicht, wenn der Rechner aus ist.

## Warum der Optimod-Eingang zurück in die MAYA22 muss

Der Rechner übernimmt die Aufnahme von der radiobox im Technikraum. Aus jeder
Aufnahme entstehen die Datei für die Mediathek und die Wiederholung am
nächsten Tag. Deshalb braucht er das Sendesignal, und zwar an dieser Stelle:

- **Hinter dem Umschalter:** Das ist genau das, was gesendet wird. Egal ob es
  aus dem Hauptstudio kommt, aus dem roten Studio (über das Umschaltrelais)
  oder vom Rechner selbst. Spielt er tagsüber eine Vorproduktion, steht sie in
  der Aufnahme wie eine Live-Sendung und kommt so auch in Mediathek und
  Wiederholung. Ein Abgriff nur am Pult würde sie verpassen, ebenso alles aus
  dem roten Studio.
- **Vor dem Optimod (unbearbeitet):** Die Wiederholung läuft beim Abspielen
  wieder durch das Optimod. So wird sie genau einmal bearbeitet, wie die
  Live-Sendung. Eine Aufnahme hinter dem Optimod ginge bei der Wiederholung
  ein zweites Mal durch AGC und Gate.
- **Kontrolle:** Der Rechner hört so, ob sein eigenes Signal wirklich am
  Optimod ankommt (Pegel, Stille), zusätzlich zur Rückmeldung des Relais.
- **Dasselbe Gerät:** Eingang und Ausgang der MAYA22 laufen mit demselben
  Takt. Für die Aufnahme braucht es kein zweites Audio-Interface.

Der heutige Abzweig hinter dem Optimod zur radiobox bleibt bis zum Ende des
Parallelbetriebs, danach wird er nicht mehr gebraucht.

## Steuerung

Der Rechner hat keine Schaltausgänge, er steuert über USB.

- **Vorschlag:** ein USB-Seriell-Adapter mit FTDI-Chip (FT232R) in
  TTL-Ausführung. Die Datenleitung **TXD** ist die Steuerleitung (über einen
  Optokoppler).
- **Herzschlag statt Dauersignal:** Solange der Rechner senden will, schickt
  er alle 250 ms ein paar Bytes (0x55 bei 1200 Baud, also ein Rechtecktakt
  auf TXD). Eine nachtriggerbare Zeitstufe hält das Relais, solange Flanken
  kommen, z. B. ein NE555 als Missing-Pulse-Detektor oder ein 74HC123. Bleibt
  der Takt **2 s** aus, fällt das Relais ab und das Studio liegt an. Das
  passiert, wenn der Rechner hängt, USB abgezogen ist oder der Strom weg ist.
  Dauernd an und dauernd aus heißen beide: Studio.
- **Rückmeldung:** Ein Hilfskontakt des Relais verbindet TXD mit **RXD**
  desselben Adapters. Der Rechner hört seine Bytes nur zurück, wenn das
  Relais wirklich angezogen hat.
- **Schalter „Studio“ im Hauptstudio:** unterbricht die Relaisspule und hat
  damit Vorrang vor dem Rechner. Dazu eine LED „Rechner auf Sendung“.

Ein Mikrocontroller (z. B. Arduino über USB) statt Adapter und Zeitstufe geht
auch, wenn er dieselben Regeln einhält: Bytes als Herzschlag, 2 s,
stromlos = Studio, Rückmeldung (z. B. jedes Byte als Echo zurück, solange
das Relais angezogen ist).

## Inbetriebnahme

Parallelbetrieb zuerst. Nachts schaltet das DCF-Relais heute hinter dem
Optimod auf die alte Wiederholung. Was der neue Rechner dann vor dem Optimod
spielt, geht also nicht auf Sendung, ist aber am Optimod-Ausgang zu hören und
mit der alten Wiederholung zu vergleichen. Erst wenn das ein paar Nächte sauber
läuft, bleibt das DCF-Relais dauerhaft auf „Live“. Die Raspberry-Pi-radiobox
ist dann Reserve.

Prüfen vor dem ersten Einsatz:

- Rechner aus, USB abgezogen, Netzteil des Umschalters aus: jedes Mal liegt
  das Studio an, spätestens nach 2 s.
- Schalter „Studio“: Studio liegt an, auch wenn der Rechner Takt gibt.
- Kein Brummen mit angeschlossenem Rechner (Masse getrennt?).
- Pegel mit dem Testton. Das Umschalten knackt nicht (der Rechner blendet
  vorher aus und schaltet in der Stille).

Offene Fragen an die Haustechnik: welche Stecker (XLR?) am Umschaltrelais und
am Optimod; ob das Optimod analog oder über AES/EBU gespeist wird.
