import assert from 'node:assert/strict';
import test from 'node:test';
import {
  openingScroll,
  canScrollVertically,
  forwardRailWheel,
  normalizeWheelDeltaY,
} from './chat-scroll.js';

test('normalizeWheelDeltaY handles pixel, line, and page wheel modes', () => {
  assert.equal(normalizeWheelDeltaY(32, 0, 500), 32);
  assert.equal(normalizeWheelDeltaY(-3, 1, 500), -48);
  assert.equal(normalizeWheelDeltaY(1, 2, 600), 600);
});

test('forwards wheel from turn navigation padding to chat scroller when navigation cannot scroll', () => {
  const scroller = { scrollTop: 120, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 0, scrollHeight: 80, clientHeight: 80 };
  let prevented = false;
  let stopped = 0;

  const forwarded = forwardRailWheel(
    {
      deltaY: 45,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      targetInNavigation: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    navigation,
    scroller,
    () => {
      stopped += 1;
    },
  );

  assert.equal(forwarded, true);
  assert.equal(prevented, true);
  assert.equal(stopped, 1);
  assert.equal(scroller.scrollTop, 165);
});

test('does not forward wheel when pointer is over a turn marker button or preview control, even when navigation has nothing to scroll', () => {
  const scroller = { scrollTop: 120, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 0, scrollHeight: 80, clientHeight: 80 };
  let prevented = false;
  let stopped = 0;

  const forwarded = forwardRailWheel(
    {
      deltaY: 45,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      targetInNavigation: true,
      targetOnControl: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    navigation,
    scroller,
    () => {
      stopped += 1;
    },
  );

  assert.equal(forwarded, false);
  assert.equal(prevented, false);
  assert.equal(stopped, 0);
  assert.equal(scroller.scrollTop, 120);
});

test('keeps native navigation scroll when navigation still has room in that direction', () => {
  const scroller = { scrollTop: 200, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 40, scrollHeight: 900, clientHeight: 400 };
  let prevented = false;
  let stopped = 0;

  const forwarded = forwardRailWheel(
    {
      deltaY: 60,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      targetInNavigation: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    navigation,
    scroller,
    () => {
      stopped += 1;
    },
  );

  assert.equal(forwarded, false);
  assert.equal(prevented, false);
  assert.equal(stopped, 0);
  assert.equal(scroller.scrollTop, 200);
});

test('chains wheel to chat scroller when scrollable navigation hits top or bottom boundary', () => {
  const scroller = { scrollTop: 300, scrollHeight: 1600, clientHeight: 600 };
  const atTop = { scrollTop: 0, scrollHeight: 900, clientHeight: 400 };
  const atBottomSubpixel = { scrollTop: 499.5, scrollHeight: 900, clientHeight: 400 };

  assert.equal(canScrollVertically(atTop, -10), false);
  assert.equal(canScrollVertically(atBottomSubpixel, 10), false);

  assert.equal(
    forwardRailWheel(
      {
        deltaY: -25,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      atTop,
      scroller,
    ),
    true,
  );
  assert.equal(scroller.scrollTop, 275);

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 40,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      atBottomSubpixel,
      scroller,
    ),
    true,
  );
  assert.equal(scroller.scrollTop, 315);
});

test('forwards wheel from outer rail blank area even when navigation can scroll, and ignores pinch or horizontal gestures', () => {
  const scroller = { scrollTop: 100, scrollHeight: 1600, clientHeight: 600 };
  const navigation = { scrollTop: 40, scrollHeight: 900, clientHeight: 400 };

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 50,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: false,
        preventDefault: () => {},
      },
      navigation,
      scroller,
    ),
    true,
  );
  assert.equal(scroller.scrollTop, 150);

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 50,
        deltaX: 0,
        deltaMode: 0,
        ctrlKey: true,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      navigation,
      scroller,
    ),
    false,
  );

  assert.equal(
    forwardRailWheel(
      {
        deltaY: 5,
        deltaX: 30,
        deltaMode: 0,
        ctrlKey: false,
        targetInNavigation: true,
        preventDefault: () => {},
      },
      navigation,
      scroller,
    ),
    false,
  );
  assert.equal(scroller.scrollTop, 150);
});

test('only a mounted unread question overrides bottom following on open', () => {
  assert.equal(openingScroll(undefined, false), 'bottom');
  assert.equal(openingScroll('q', false), 'bottom');
  assert.equal(openingScroll('q', true), 'question');
});
