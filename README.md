# Creative Group Scrapbook

The group's shared scrapbook: the Miro-style board, member pages, community posts, check-ins, the bookshelf (with the Recipe Book and Gift Ideas), My growth, and a host-only Contacts page.

It runs as a plain website. Members sign in with an email and password and join with an invite code. Nobody needs a Claude account. The data, photos and sign-ins live in your Supabase project.

## Setup (about 15 minutes, once)

### 1. Set up the database in Supabase
1. In Supabase, create a new project (any name, such as `creative-group`). Save the database password somewhere safe.
2. Open **SQL Editor** > **New query**.
3. Open `supabase/setup.sql` from this repository, copy all of it, and paste it in.
4. Find the line marked `CHANGE ME` and replace `change-me-123` with the invite code you want, such as `quilt2027`.
5. Press **Run**. It should say "Success. No rows returned."

### 2. Turn off email confirmation
Supabase's built-in email sender only sends a few emails an hour, so new members could get stuck waiting for a confirmation email.
1. Go to **Authentication** > **Sign In / Providers** > **Email**.
2. Turn off **Confirm email** and save.

Members are still protected: without your invite code an account can't see or add anything.

### 3. Connect the site to Supabase
1. In Supabase, click **Connect** at the top of the project (or go to **Project Settings** > **API Keys**).
2. Copy the **Project URL** and the **publishable key** (or the older **anon public** key). Do not use the secret or service_role key.
3. Open `config.js` in this repository on GitHub, click the pencil to edit, paste the two values in place of the placeholders, and commit.

Both values are safe to be public. The database rules decide who can read and write.

### 4. Put the site online
**GitHub Pages** (free if the repository is public; the code is public but the group's data is not, because it lives in Supabase):
1. In the repository, go to **Settings** > **General**, scroll to **Danger Zone**, and change visibility to **Public**.
2. Go to **Settings** > **Pages**. Under **Build and deployment**, pick **Deploy from a branch**, branch **main**, folder **/ (root)**, and save.
3. After a minute or two the address appears at the top of that page, such as `https://yourname.github.io/creative-group-scrapbook/`.

**Netlify** (if you want to keep the repository private): sign in at netlify.com with GitHub, choose **Add new site** > **Import an existing project**, pick this repository, leave the build settings empty, and deploy.

### 5. Tell Supabase the site's address
In Supabase, go to **Authentication** > **URL Configuration** and set **Site URL** to your site's address. Also add it under **Redirect URLs**. Password reset links then come back to the site.

### 6. Join first, as the host
Open the site, click **New here? Create an account**, and join with your invite code. **The first person to join becomes the host**, so do this before you send the link to anyone.

As the host you get:
- **Group** (top right): the invite link to send, a place to change the invite code, and the member list, where you can remove someone.
- **Contacts**: everyone's name, phone and email, with **Download Excel file**.
- **Customize**: the site title, welcome text and gatherings.

## Updates that need a Supabase step
- **Latest changes pane on the Board** (added Dec 16): if you set up the database before this, open `supabase/activity.sql`, paste it into the Supabase SQL Editor and press Run. New setups already include it in `setup.sql`.
- **Contacts lists everyone who joined** (added Dec 16): if you set up the database before this, run `supabase/contacts.sql` the same way.

## Who can see what
- Only signed-in people who joined with the invite code can see anything.
- Members can add to the board, community, shelf, recipes and gifts, and edit their own page and check-ins.
- Contact details are visible only to the host (and each person sees their own).
- My growth is private to each person. Even the host can't see it.
- The Latest changes pane on the Board shows who added, edited or removed things. It never shows contact details or anything from My growth.
- Photos and files are stored with long random addresses. Anyone who has an exact photo address could open that one photo, but the addresses aren't listed anywhere outside the group.

## Files
- `index.html`: the site.
- `hub.js`: sign-in, invite codes, and the connection to Supabase.
- `config.js`: your Supabase address and key.
- `vendor/supabase.js`: the Supabase library (version 2.120.1).
- `supabase/setup.sql`: the database setup.
