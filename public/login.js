import { h, api } from './ui.js';

const card = document.getElementById('card');
const params = new URLSearchParams(location.search);
let mode = params.get('mode') === 'signup' ? 'signup' : 'signin';

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
}

function render() {
  card.replaceChildren();
  card.classList.remove('swap-enter');
  void card.offsetWidth;
  card.classList.add('swap-enter');

  const error = h('div', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn btn-ink', type: 'submit', style: { height: '44px', marginTop: '4px' } },
    mode === 'signin' ? 'Sign in' : 'Create account');

  let form;
  if (mode === 'signin') {
    form = h('form', { novalidate: true },
      field('Email', h('input', { class: 'input', type: 'email', name: 'email', autocomplete: 'email', required: true, autofocus: true })),
      field('Password', h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'current-password', required: true })),
      error, submit);
  } else {
    const roleRadio = (value, title, sub, checked) =>
      h('label', {}, h('input', { type: 'radio', name: 'role', value, checked }), h('b', {}, title), h('small', {}, sub));
    const studentOnly = h('div', { class: 'two' },
      field('Grade', h('input', { class: 'input', name: 'grade', placeholder: '11', inputmode: 'numeric', maxlength: 12 })),
      field('School', h('input', { class: 'input', name: 'school', placeholder: 'Optional', maxlength: 120 })));
    form = h('form', { novalidate: true },
      h('div', { class: 'role-pick', role: 'radiogroup', 'aria-label': 'I am a' },
        roleRadio('student', 'Student', 'I do the homework', true),
        roleRadio('parent', 'Parent', 'I keep an eye on it', false)),
      field('Your name', h('input', { class: 'input', name: 'name', autocomplete: 'name', required: true, maxlength: 80 })),
      field('Email', h('input', { class: 'input', type: 'email', name: 'email', autocomplete: 'email', required: true })),
      field('Password', h('input', { class: 'input', type: 'password', name: 'password', autocomplete: 'new-password', required: true, minlength: 8 }), 'At least 8 characters'),
      studentOnly, error, submit);
    form.addEventListener('change', (e) => {
      if (e.target.name === 'role') studentOnly.hidden = e.target.value !== 'student';
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.textContent = '';
    const data = Object.fromEntries(new FormData(form));
    if (!data.email || !data.password || (mode === 'signup' && !data.name)) {
      error.textContent = 'Please fill in every field.';
      return;
    }
    submit.disabled = true;
    try {
      const out = await api(mode === 'signin' ? '/api/login' : '/api/signup', { method: 'POST', body: data });
      location.href = out.redirect;
    } catch (err) {
      error.textContent = err.message;
      submit.disabled = false;
    }
  });

  card.append(
    h('div', { class: 'eyebrow' }, mode === 'signin' ? 'Welcome back' : 'New here'),
    h('h2', {}, mode === 'signin' ? 'Sign in' : 'Make an account'),
    h('p', { class: 'sub' }, mode === 'signin'
      ? 'Pick up where you left off.'
      : 'Students connect their school accounts. Parents link with a family code.'),
    form,
    h('p', { class: 'switch' },
      mode === 'signin' ? 'No account yet? ' : 'Already have one? ',
      h('button', { type: 'button', onclick: () => { mode = mode === 'signin' ? 'signup' : 'signin'; history.replaceState(null, '', mode === 'signup' ? '?mode=signup' : '/login'); render(); } },
        mode === 'signin' ? 'Create an account' : 'Sign in')),
  );
}

render();
