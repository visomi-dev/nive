import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

import { NavigationHeading } from '../shared/navigation-heading';
import { Heading, LinkButton, Text } from '../ui';

@Component({
  selector: 'app-home',
  imports: [Heading, LinkButton, NavigationHeading, RouterLink, Text],
  templateUrl: './home.html',
})
export class Home {}
