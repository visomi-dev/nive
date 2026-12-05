import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { NavigationHeading } from '../../shared/navigation-heading';
import { Card, Heading, LinkButton, Text } from '../../ui';

@Component({
  selector: 'app-welcome',
  imports: [Card, NavigationHeading, Heading, LinkButton, RouterLink, Text],
  templateUrl: './welcome.html',
  styleUrl: './welcome.css',
})
export class Welcome {}
