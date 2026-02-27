# Cambio

A fast-paced multiplayer card game playable on any device over your local network.

## Running the Server

```bash
npm install
npm start
```

The server starts on port 3000. You'll see output like:

```
===========================================
       CAMBIO GAME SERVER RUNNING
===========================================
  Local:   http://localhost:3000
  Network: http://192.168.1.XXX:3000
-------------------------------------------
  Share the Network URL with other players
  on the same WiFi to join the game!
===========================================
```

## Sharing with Friends

1. Make sure everyone is on the **same WiFi network**
2. Share the **Network URL** shown in the terminal (the `http://192.168.1.XXX:3000` one)
3. Friends open that URL in any browser on their phone or laptop
4. One person clicks **Create Room** and shares the 4-letter room code
5. Others click **Join** and enter the room code
6. Host clicks **Start Game** once 2-6 players have joined
