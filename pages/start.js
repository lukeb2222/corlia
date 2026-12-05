// Static edition start page: first-time setup, then choose student or parent view.
import { h } from '../public/ui.js';
import { loadStore, saveStore, createStore } from './local-api.js';

const card = document.getElementById('card');

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
}

function open(view) {
  const s = loadStore();
  s.view = view;
  saveStore(s);
  location.href = 'app.html';
}

function renderSetup() {
  const error = h('div', { class: 'form-error', role: 'alert' });
  const form = h('form', { novalidate: true },
    field('Student’s name', h('input', { class: 'input', name: 'studentName', required: true, maxlength: 80, autocomplete: 'off', autofocus: true })),
    h('div', { class: 'two' },
      field('Grade', h('input', { class: 'input', name: 'grade', placeholder: '11', inputmode: 'numeric', maxlength: 12 })),
      field('School', h('input', { class: 'input', name: 'school', placeholder: 'Optional', maxlength: 120 }))),
    field('Parent or guardian', h('input', { class: 'input', name: 'parentName', maxlength: 80, placeholder: 'Optional, adds a parent view' })),
    error,
    h('button', { class: 'btn btn-ink', type: 'submit', style: { height: '44px', marginTop: '4px' } }, 'Start using Corlia'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    if (!d.studentName.trim()) { error.textContent = 'Please enter the student’s name.'; return; }
    createStore({ studentName: d.studentName.trim().slice(0, 80), grade: d.grade.trim(), school: d.school.trim(), parentName: d.parentName.trim().slice(0, 80) });
    open('student');
  });
  card.replaceChildren(
    h('div', { class: 'eyebrow' }, 'Set up'),
    h('h2', {}, 'Make it yours'),
    h('p', { class: 'sub' }, 'Everything stays in this browser. Nothing to sign up for.'),
    form);
}

function renderChooser(s) {
  const choice = (view, title, sub) => h('button', {
    type: 'button', class: 'choice', onclick: () => open(view),
  }, h('span', { class: 'avatar' }, title.trim()[0]?.toUpperCase() || '?'), h('span', {}, h('b', {}, title), h('small', {}, sub)), h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'));
  card.replaceChildren(
    h('div', { class: 'eyebrow' }, 'Welcome back'),
    h('h2', {}, 'Who’s here?'),
    h('p', { class: 'sub' }, 'Both views share the same list.'),
    h('div', { class: 'choices' },
      choice('student', s.student.name, 'Student view: the checklist'),
      s.parent ? choice('parent', s.parent.name, `Parent view: ${s.student.name.split(' ')[0]}’s homework`) : null),
    s.parent ? null : h('p', { class: 'switch' }, 'You can add a parent view later from the Family page.'));
}

const s = loadStore();
if (s) renderChooser(s); else renderSetup();
