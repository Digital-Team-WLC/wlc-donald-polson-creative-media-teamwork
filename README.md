# The Teamwork Studio

Interactive whiteboard activities for Donald Polson’s Creative Media class at West London College.

[Open the Teamwork Studio](https://umairabdullah-wlc.github.io/wlc-donald-polson-creative-media-teamwork/)

- **One whiteboard.** Choose **Start on one whiteboard** and select Team A or Team B whenever they take a turn.
- **Separate screens.** Choose **Connect separate screens**. Open **Team join codes and links** and give each team its own link or code. Leave the host screen open for the scoreboard.
- Each team works through 33 questions across teamwork skills, leadership, scenario matching and conflict resolution. The role-play observation activity can be used with the class’s assigned Bodyswaps activity or acted out in the room.
- **Review answers and observations** on the host screen. **End session** displays final scores and stops new submissions.

The activity needs an internet connection. It uses temporary browser identities without sign-in forms, accounts for learners, or learner names. An open room expires after six hours. Return on the same browser and choose **Resume this screen** to continue.

GitHub Pages serves the static front end. The WLC Supabase project stores room state and scores answers on the server. Its migration in `supabase/migrations/` extends the existing Teamwork Studio question bank and tables.
