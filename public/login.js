import { h, api } from './ui.js';

const card = document.getElementById('card');
const params = new URLSearchParams(location.search);
const resetToken = location.pathname === '/reset' ? params.get('token') || '' : '';
let mode = resetToken ? 'reset' : ['signup', 'forgot'].includes(params.get('mode')) ? params.get('mode') : 'signin';
let role = params.get('role') === 'parent' ? 'parent' : 'student';
const invite = (params.get('invite') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
let inviteName = null; // first name of the student who invited this parent
let googleOn = false;
let startError = params.get('error') || '';

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
}

function googleMark() {
  const el = h('svg', { viewBox: '0 0 18 18', width: 18, height: 18, 'aria-hidden': 'true' });
  for (const [d, fill] of [
    ['M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z', '#4285F4'],
    ['M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z', '#34A853'],
    ['M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z', '#FBBC05'],
    ['M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z', '#EA4335'],
  ]) el.append(h('path', { d, fill }));
  return el;
}

function googleHref() {
  const q = new URLSearchParams();
  if (mode === 'signup') q.set('role', role);
  if (invite) q.set('invite', invite);
  const s = q.toString();
  return `/auth/google/login${s ? `?${s}` : ''}`;
}

function setUrl() {
  const q = new URLSearchParams();
  if (mode === 'signup' || mode === 'forgot') q.set('mode', mode);
  if (mode === 'signup' && role === 'parent') q.set('role', 'parent');
  if (invite) q.set('invite', invite);
  const s = q.toString();
  history.replaceState(null, '', `/login${s ? `?${s}` : ''}`);
}

// "Forgot password?" and "Choose a new password" screens.
function renderRecovery() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const done = h('p', { class: 'sub', role: 'status' });
  const submit = h('button', { class: 'btn btn-ink', type: 'submit', style: { height: '44px', marginTop: '4px' } },
    mode === 'forgot' ? 'Email me a reset link' : 'Save new password');
  const form = mode === 'forgot'
    ? h('form', { novalidate: true }, field('Email', h('input', { class: 'input', type: 'email', name: 'email', autocomplete: 'email', required: true })), error, submit)
    : h('form', { novalidate: true },
      field('New password', h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 8 }), 'At least 8 characters'),
      error, submit);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    const data = Object.fromEntries(new FormData(form));
    submit.disabled = true;
    try {
      if (mode === 'forgot') {
        if (!data.email) throw new Error('Enter the email you signed up with.');
        await api('/api/password/forgot', { method: 'POST', body: data });
        form.replaceWith(done);
        done.textContent = `If there’s a Corlia account for ${data.email}, a reset link is on its way. It works for one hour. Check your spam folder if it doesn’t arrive in a few minutes.`;
      } else {
        if ((data.password || '').length < 8) throw new Error('Use at least 8 characters.');
        const out = await api('/api/password/reset', { method: 'POST', body: { token: resetToken, password: data.password } });
        location.href = out.redirect;
      }
    } catch (err) {
      error.textContent = err.message;
      submit.disabled = false;
    }
  });
  card.append(
    h('div', { class: 'eyebrow' }, 'Password'),
    h('h2', {}, mode === 'forgot' ? 'Forgot your password?' : 'Choose a new password'),
    h('p', { class: 'sub' }, mode === 'forgot' ? 'Enter your email and we’ll send you a link to choose a new one.' : 'You’ll be signed in straight after.'),
    form,
    h('p', { class: 'switch' }, 'Remembered it? ',
      h('button', { type: 'button', onclick: () => { mode = 'signin'; setUrl(); render(); } }, 'Sign in')));
}

function render() {
  card.replaceChildren();
  card.classList.remove('swap-enter');
  void card.offsetWidth;
  card.classList.add('swap-enter');
  if (mode === 'forgot' || mode === 'reset') return renderRecovery();

  const error = h('div', { class: 'form-error', role: 'alert' }, startError);
  startError = '';
  const submit = h('button', { class: 'btn btn-ink', type: 'submit', style: { height: '44px', marginTop: '4px' } },
    mode === 'signin' ? 'Sign in' : 'Create account');

  let form;
  if (mode === 'signin') {
    form = h('form', { novalidate: true },
      field('Email', h('input', { class: 'input', type: 'email', name: 'email', autocomplete: 'email', required: true })),
      field('Password', h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'current-password', required: true })),
      h('button', { type: 'button', class: 'linkish forgot', onclick: () => { mode = 'forgot'; setUrl(); render(); } }, 'Forgot password?'),
      error, submit);
  } else {
    const studentOnly = h('div', { class: 'two', hidden: role !== 'student' },
      field('Grade', h('input', { class: 'input', name: 'grade', placeholder: '11', inputmode: 'numeric', maxlength: 12 })),
      field('School', h('input', { class: 'input', name: 'school', placeholder: 'Optional', maxlength: 120 })));
    form = h('form', { novalidate: true },
      field('Your name', h('input', { class: 'input', name: 'name', autocomplete: 'name', required: true, maxlength: 80 })),
      field('Email', h('input', { class: 'input', type: 'email', name: 'email', autocomplete: 'email', required: true })),
      field('Password', h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 8 }), 'At least 8 characters'),
      studentOnly, error, submit);
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    const data = Object.fromEntries(new FormData(form));
    if (!data.email || !data.password || (mode === 'signup' && !data.name)) {
      error.textContent = 'Please fill in every field.';
      return;
    }
    if (mode === 'signup') data.role = role;
    if (invite) data.invite = invite;
    submit.disabled = true;
    try {
      const out = await api(mode === 'signin' ? '/api/login' : '/api/signup', { method: 'POST', body: data });
      location.href = out.redirect;
    } catch (err) {
      error.textContent = err.message;
      submit.disabled = false;
    }
  });

  // Who is this for? (sign-up only, and not when a parent arrived from an invite)
  let rolePick = null;
  if (mode === 'signup' && !inviteName) {
    const roleRadio = (value, title, sub) =>
      h('label', {}, h('input', { type: 'radio', name: 'role', value, checked: role === value }), h('b', {}, title), h('small', {}, sub));
    rolePick = h('div', { class: 'role-pick', role: 'radiogroup', 'aria-label': 'I am a' },
      roleRadio('student', 'Student', 'I do the homework'),
      roleRadio('parent', 'Parent', 'I keep an eye on it'));
    rolePick.addEventListener('change', (e) => { role = e.target.value; setUrl(); render(); });
  }

  const googleBtn = googleOn
    ? h('a', { class: 'btn btn-google', href: googleHref() }, googleMark(),
      mode === 'signup' && role === 'student' ? 'Continue with school Google' : 'Continue with Google')
    : null;
  const googleNote = googleOn && mode === 'signup' && role === 'student'
    ? h('p', { class: 'google-note' }, 'Use the Google account you use for Classroom. Your assignments come in straight away; there’s nothing else to set up.')
    : null;

  let eyebrow = mode === 'signin' ? 'Welcome back' : 'New here';
  let title = mode === 'signin' ? 'Sign in' : 'Make an account';
  let sub = mode === 'signin'
    ? 'Pick up where you left off.'
    : role === 'student' ? 'Bring in your homework from Google Classroom and Blackbaud.' : 'See your child’s homework on your own phone.';
  if (invite && inviteName) {
    eyebrow = 'You’re invited';
    title = mode === 'signin' ? `Follow ${inviteName}’s homework` : `Join ${inviteName} on Corlia`;
    sub = mode === 'signin'
      ? `Sign in and you’ll be linked to ${inviteName} straight away.`
      : `${inviteName} invited you to see their homework checklist. Make an account and you’re linked automatically.`;
  }

  card.append(...[
    h('div', { class: 'eyebrow' }, eyebrow),
    h('h2', {}, title),
    h('p', { class: 'sub' }, sub),
    rolePick,
    googleBtn,
    googleNote,
    googleBtn ? h('div', { class: 'or' }, h('span', {}, 'or with email')) : null,
    form,
    h('p', { class: 'switch' },
      mode === 'signin' ? 'No account yet? ' : 'Already have one? ',
      h('button', { type: 'button', onclick: () => { mode = mode === 'signin' ? 'signup' : 'signin'; setUrl(); render(); } },
        mode === 'signin' ? 'Create an account' : 'Sign in')),
    mode === 'signup' ? h('p', { class: 'fine' }, 'By creating an account you agree to how Corlia handles your data: ', h('a', { href: '/privacy' }, 'Privacy'), '.') : null,
  ].filter(Boolean));
  if (rolePick) rolePick.after(h('div', { style: { height: '18px' } }));
}

async function start() {
  const [config, inv] = await Promise.all([
    api('/api/config').catch(() => ({})),
    invite ? api(`/api/invite/${invite}`).catch((err) => ({ error: err.message })) : null,
  ]);
  googleOn = Boolean(config.google);
  if (inv?.studentFirstName) {
    inviteName = inv.studentFirstName;
    role = 'parent';
    document.body.classList.add('invited');
  } else if (inv?.error && !startError) {
    startError = inv.error;
  }
  render();
}

start();
